import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

test("aborting a pending creation cancels the transport and removes the FIFO", async () => {
  const controller = new AbortController();
  let fifo;
  const backend = createBackend({
    env: { REX_BLOCK: parent },
    run: async (args, options) => {
      if (args[0] === "whoami")
        return JSON.stringify({
          block_id: parent,
          session_id: session,
          endpoint: "unix:/test",
        });
      if (args[1] === "inspect")
        return JSON.stringify({
          block: { block_id: parent },
          session_id: session,
        });
      assert.equal(args[0], "run");
      fifo = args[args.indexOf("--") + 3];
      assert.equal(options?.signal, controller.signal);
      const pending = new Promise((_, reject) =>
        options.signal.addEventListener(
          "abort",
          () => reject(options.signal.reason),
          { once: true },
        ),
      );
      controller.abort(new Error("cancel during creation"));
      return pending;
    },
  });
  await assert.rejects(
    backend.launch({
      cwd: tmpdir(),
      command: "/bin/sh",
      args: [],
      signal: controller.signal,
    }),
    /cancel during creation/,
  );
  await assert.rejects(lstat(fifo), { code: "ENOENT" });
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
    let claimDirectory;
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
          claimDirectory = join(dirname(argv[1]), "claim");
          launch = () =>
            exec(file, argv, {
              env: {
                REX_BLOCK: child,
                PATH: `${dir}:${process.env.PATH}`,
                CLOSE_LOG: log,
              },
              timeout: 2000,
            });
          if (!late) {
            await launch();
            assert.ok((await lstat(claimDirectory)).isDirectory());
          }
          return "invalid json";
        }
        if (verb === "close") {
          // Before rollback closes an early child, a delayed launcher must
          // already be unable to publish its ID at the original location.
          await assert.rejects(lstat(claimDirectory), { code: "ENOENT" });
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
