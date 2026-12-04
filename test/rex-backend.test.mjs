import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import createRexBackend from "pi-cohort-mux-rex/execution-backend";

const exec = promisify(execFile);
const rex = async (...args) =>
  (await exec("rex", ["--autostart=false", ...args], { timeout: 8000 })).stdout;

test("Rex cannot select an implicit or abbreviated parent", async () => {
  for (const parent of [undefined, "", "focused", "block:abc"]) {
    const backend = createRexBackend({ env: { REX_BLOCK: parent } });
    assert.equal((await backend.detect()).available, false);
    await assert.rejects(backend.launch({}), /REX_BLOCK/);
  }
});

test("Rex rejects unsupported launch inputs before creating a block", async () => {
  const parent = "block:00000000-0000-7000-8000-000000000001";
  const backend = createRexBackend({ env: { REX_BLOCK: parent } });
  await assert.rejects(
    backend.launch({ secretPipePath: "/unused" }),
    /secretPipePath/,
  );
  const bad = createRexBackend({
    placement: "other",
    env: { REX_BLOCK: parent },
  });
  assert.equal((await bad.detect()).available, false);
  await assert.rejects(bad.launch({}), /placement/);
  assert.equal((await backend.reattach({})).status, "unknown");
  await backend.close({ surface: { id: parent } }, "explicit_cleanup");
});

test("Rex reports exits, retains failed output across release, and closes by persisted handle", {
  skip:
    process.env.PI_COHORT_MUX_REX_SPIKE === "1"
      ? false
      : "requires a local Rex server",
  timeout: 25000,
}, async (t) => {
  const setup = JSON.parse(
    await rex(
      "new",
      "rex-backend-test",
      "--shell=none",
      "--json",
      "--",
      "/bin/cat",
    ),
  );
  const session = setup.session_id;
  assert.match(session, /^session:[\da-f-]+$/);
  t.after(() => rex("kill", session));
  const parent = setup.initial_windows[0].block_ids[0];
  const env = { ...process.env, REX_BLOCK: parent };
  const again = createRexBackend({ env });
  assert.equal((await again.detect()).available, true);
  for (const [placement, status] of [
    ["tab", 7],
    ["split", 0],
  ]) {
    const backend = createRexBackend({ env, placement });
    const lease = await backend.launch({
      command: "/bin/sh",
      args: [
        "-c",
        'test "$REX_BLOCK" != inherited && test "$MUX_CANARY" = "value with spaces" || exit 99; echo retained-output; exit "$1"',
        "child",
        String(status),
      ],
      cwd: process.cwd(),
      environment: { REX_BLOCK: "inherited", MUX_CANARY: "value with spaces" },
      signal: new AbortController().signal,
    });
    t.after(() => lease.release());
    const handle = JSON.parse(JSON.stringify(lease.handle));
    const next = () => lease.events.next().then(({ value }) => value);
    assert.deepEqual(await next().then((e) => [e.type, e.status]), [
      "exited",
      status,
    ]);
    if (status !== 0) {
      await lease.release();
      const retained = await again.reattach(handle);
      assert.equal(retained.status, "present");
      t.after(() => retained.lease.release());
      assert.match(
        await rex("capture", "-s", session, "-b", handle.surface.id, "--trim"),
        /retained-output/,
      );
      await again.close(handle, "explicit_cleanup");
    } else {
      assert.equal((await next()).type, "surface_closed");
    }
    assert.equal((await again.reattach(handle)).status, "gone");
    await again.close(handle, "explicit_cleanup");
  }
  assert.equal(
    JSON.parse(await rex("session", "inspect", session, "--json"))
      .active_window_id,
    setup.initial_windows[0].window_id,
  );
});
