import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import createBackend from "pi-cohort-mux-rex/execution-backend";

const exec = promisify(execFile);
const parent = `block:${randomUUID()}`;
const child = `block:${randomUUID()}`;
const session = `session:${randomUUID()}`;
const handle = {
  protocolVersion: 1,
  backend: "rex",
  surface: { kind: "block", id: child },
  data: { sessionId: session },
};

test("a snapshot does not hide a disconnected Rex watcher", async () => {
  const backend = createBackend({
    env: { REX_BLOCK: parent },
    run: async ([cmd, verb]) => {
      if (cmd === "block" && verb === "call") return '{"last_exit":null}';
      throw new Error("wait disconnected");
    },
  });
  const { lease } = await backend.reattach(handle);
  try {
    await lease.events.next(); // reattachment snapshot
    assert.equal(
      (await lease.events.next()).value.type,
      "backend_disconnected",
    );
    assert.ok(
      (await lease.reconcile()).some((f) => f.type === "backend_disconnected"),
    );
  } finally {
    await lease.release();
  }
});

for (const late of [false, true])
  test(`lost Rex creation reply closes only its child (${late ? "after" : "before"} rollback)`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "rex-recovery-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const log = join(dir, "closed");
    await writeFile(
      join(dir, "rex"),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$CLOSE_LOG"\n',
      { mode: 0o700 },
    );
    let launch;
    const closed = [];
    const backend = createBackend({
      env: { REX_BLOCK: parent },
      run: async (args) => {
        const [cmd, verb] = args;
        if (cmd === "whoami")
          return JSON.stringify({
            block_id: parent,
            session_id: session,
            endpoint: "unix:/test",
          });
        if (verb === "inspect")
          return JSON.stringify({
            block: { block_id: parent },
            session_id: session,
          });
        if (cmd === "run") {
          const [file, ...argv] = args.slice(args.indexOf("--") + 1);
          launch = () =>
            exec(file, argv, {
              env: {
                REX_BLOCK: child,
                PATH: `${dir}:${process.env.PATH}`,
                CLOSE_LOG: log,
              },
              timeout: 2000,
            });
          if (!late) await launch();
          return "invalid json";
        }
        if (verb === "close") {
          closed.push(args);
          return "";
        }
        throw Error("unexpected call");
      },
    });
    await assert.rejects(
      backend.launch({
        cwd: dir,
        command: "/bin/sh",
        args: ["-c", 'touch "$1"', "child", join(dir, "started")],
      }),
      SyntaxError,
    );
    if (!late) {
      assert.deepEqual(closed, [["block", "close", "-s", session, child]]);
      return;
    }
    await launch().catch(() => {});
    await assert.rejects(readFile(join(dir, "started")), { code: "ENOENT" });
    assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), [
      "--autostart=false",
      "block",
      "close",
      "-s",
      session,
      child,
    ]);
  });
