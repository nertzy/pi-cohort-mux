import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import createRexBackend from "pi-cohort-mux-rex/execution-backend";

const exec = promisify(execFile);
const rex = async (...args) =>
  (await exec("rex", ["--autostart=false", ...args], { timeout: 8000 })).stdout;

function fakeRexTransport({ onProcessCall, onBlockClose, ...options } = {}) {
  const parent = `block:${randomUUID()}`;
  const session = `session:${randomUUID()}`;
  const blocks = new Map();
  const closed = [];
  const waits = [];
  let processCalls = 0;
  let closeCalls = 0;

  const run = async (args, { signal } = {}) => {
    const [cmd, verb] = args;
    if (cmd === "whoami") {
      return JSON.stringify({
        block_id: parent,
        session_id: session,
        endpoint: "unix:/fake",
        rex_version: "test",
      });
    }
    if (cmd === "block" && verb === "inspect") {
      return JSON.stringify({
        block: { block_id: parent },
        session_id: session,
      });
    }
    if (cmd === "run") {
      const id = `block:${randomUUID()}`;
      await readFile(args[args.indexOf("--") + 3]);
      blocks.set(id, { lastExit: null });
      return JSON.stringify({ block_ids: [id] });
    }
    const id = args.includes("-b")
      ? args[args.indexOf("-b") + 1]
      : args[args.indexOf("-s") + 2];
    const block = blocks.get(id);
    if (!block) throw Object.assign(new Error("not found"), { code: 3 });
    if (cmd === "wait") {
      if (block.lastExit) return JSON.stringify(block.lastExit);
      let resolveExit;
      let resolveAborted;
      const aborted = new Promise((resolve) => {
        resolveAborted = resolve;
      });
      const wait = {
        id,
        signal,
        aborted,
        finish(exit) {
          block.lastExit = exit;
          resolveExit(exit);
        },
      };
      waits.push(wait);
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          resolveAborted();
          reject(signal.reason);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        resolveExit = (exit) => {
          signal.removeEventListener("abort", onAbort);
          const stdout = JSON.stringify(exit);
          if (exit.exit_code === 0) resolve(stdout);
          else reject(Object.assign(new Error("child failed"), { stdout }));
        };
      });
    }
    if (cmd === "block" && verb === "call") {
      processCalls += 1;
      const snapshot = JSON.stringify({ last_exit: block.lastExit });
      if (onProcessCall) await onProcessCall();
      return snapshot;
    }
    if (cmd === "block" && verb === "close") {
      closeCalls += 1;
      if (onBlockClose) await onBlockClose(id);
      blocks.delete(id);
      closed.push(id);
      return "";
    }
    throw new Error(`unexpected command ${cmd}`);
  };

  return {
    backend: createRexBackend({ env: { REX_BLOCK: parent }, run, ...options }),
    blocks,
    closed,
    waits,
    get processCalls() {
      return processCalls;
    },
    get closeCalls() {
      return closeCalls;
    },
    launch: (backend) =>
      backend.launch({
        command: "/bin/true",
        args: [],
        cwd: process.cwd(),
        environment: {},
        signal: new AbortController().signal,
      }),
  };
}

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

test("Rex closes a released block once its child exits 0", async () => {
  const fake = fakeRexTransport({ releaseWaitMs: 500 });
  const lease = await fake.launch(fake.backend);
  const id = lease.handle.surface.id;
  assert.equal(fake.waits.length, 1);

  await lease.release();
  assert.equal(fake.blocks.has(id), true);
  assert.equal(fake.waits[0].signal.aborted, false);

  fake.waits[0].finish({ exit_code: 0 });
  await delay(10);

  assert.deepEqual(fake.closed, [id]);
  assert.equal(fake.blocks.has(id), false);
  assert.equal((await fake.backend.reattach(lease.handle)).status, "gone");
});

test("Rex keeps a released block open when its child exits non-zero or by signal", async () => {
  for (const exit of [
    { exit_code: 7 },
    { exit_code: -1, error: "signal: killed" },
  ]) {
    const fake = fakeRexTransport({ releaseWaitMs: 500 });
    const lease = await fake.launch(fake.backend);
    const id = lease.handle.surface.id;

    await lease.release();
    assert.equal(fake.waits[0].signal.aborted, false);

    fake.waits[0].finish(exit);
    await delay(20);

    assert.deepEqual(fake.closed, []);
    assert.equal(fake.blocks.has(id), true);
    assert.equal(fake.processCalls, 0);
  }
});

test("Rex bounds post-release waiting without blocking release or leaking the wait", async () => {
  const fake = fakeRexTransport({ releaseWaitMs: 40 });
  const lease = await fake.launch(fake.backend);
  const id = lease.handle.surface.id;

  const started = performance.now();
  await lease.release();
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 40, `release should not block (took ${elapsed}ms)`);
  assert.equal(fake.waits[0].signal.aborted, false);

  const guard = new AbortController();
  try {
    await Promise.race([
      fake.waits[0].aborted,
      delay(1000, undefined, { signal: guard.signal }).then(() => {
        throw new Error("post-release wait did not abort within bound");
      }),
    ]);
  } finally {
    guard.abort();
  }

  assert.equal(fake.waits[0].signal.aborted, true);
  assert.deepEqual(fake.closed, []);
  assert.equal(fake.blocks.has(id), true);
});

test("Rex cancels a pending post-release wait on explicit close or reattach", async () => {
  const closedFake = fakeRexTransport({ releaseWaitMs: 10000 });
  const closedLease = await closedFake.launch(closedFake.backend);
  await closedLease.release();
  assert.equal(closedFake.waits[0].signal.aborted, false);

  await closedFake.backend.close(closedLease.handle, "explicit_cleanup");
  assert.equal(closedFake.waits[0].signal.aborted, true);

  const reattachFake = fakeRexTransport({ releaseWaitMs: 10000 });
  const first = await reattachFake.launch(reattachFake.backend);
  const id = first.handle.surface.id;
  await first.release();
  assert.equal(reattachFake.waits[0].signal.aborted, false);

  const reattached = await reattachFake.backend.reattach(first.handle);
  assert.equal(reattached.status, "present");
  assert.equal(reattachFake.waits[0].signal.aborted, true);
  assert.equal(reattachFake.waits.length, 2);

  await reattached.lease.release();
  reattachFake.waits[1].finish({ exit_code: 0 });
  await delay(10);

  assert.deepEqual(reattachFake.closed, [id]);
  assert.equal(reattachFake.blocks.has(id), false);
});

test("Rex cancels a pending post-release wait before reattach queries state", async () => {
  let stateStarted;
  let releaseState;
  const statePending = new Promise((resolve) => {
    stateStarted = resolve;
  });
  const stateGate = new Promise((resolve) => {
    releaseState = resolve;
  });
  const fake = fakeRexTransport({
    releaseWaitMs: 10000,
    onProcessCall: () => {
      stateStarted();
      return stateGate;
    },
  });

  const first = await fake.launch(fake.backend);
  const id = first.handle.surface.id;
  await first.release();
  assert.equal(fake.waits[0].signal.aborted, false);

  const reattachPromise = fake.backend.reattach(first.handle);
  await statePending;
  assert.equal(fake.waits[0].signal.aborted, true);

  // Simulate the child exiting 0 while reattach's state query is still in flight.
  fake.waits[0].finish({ exit_code: 0 });
  await delay(10);
  assert.deepEqual(fake.closed, []);
  assert.equal(fake.blocks.has(id), true);

  releaseState();
  const reattached = await reattachPromise;
  assert.equal(reattached.status, "present");

  const events = reattached.lease.events[Symbol.asyncIterator]();
  assert.equal((await events.next()).value.type, "unknown");
  const exitEvent = (await events.next()).value;
  assert.equal(exitEvent.type, "exited");
  assert.equal(exitEvent.status, 0);
  assert.equal((await events.next()).value.type, "surface_closed");
  assert.deepEqual(fake.closed, [id]);
  await reattached.lease.release();
});

test("Rex cancels a pending post-release wait before explicit block close", async () => {
  let closeStarted;
  let releaseClose;
  const closePending = new Promise((resolve) => {
    closeStarted = resolve;
  });
  const closeGate = new Promise((resolve) => {
    releaseClose = resolve;
  });
  const inFlight = fakeRexTransport({
    releaseWaitMs: 10000,
    onBlockClose: () => {
      closeStarted();
      return closeGate;
    },
  });

  const lease = await inFlight.launch(inFlight.backend);
  const id = lease.handle.surface.id;
  await lease.release();
  assert.equal(inFlight.waits[0].signal.aborted, false);

  const closePromise = inFlight.backend.close(lease.handle, "explicit_cleanup");
  await closePending;
  assert.equal(inFlight.waits[0].signal.aborted, true);

  inFlight.waits[0].finish({ exit_code: 0 });
  await delay(10);
  assert.equal(inFlight.closeCalls, 1);

  releaseClose();
  await closePromise;
  assert.equal(inFlight.closeCalls, 1);
  assert.deepEqual(inFlight.closed, [id]);

  const failing = fakeRexTransport({
    releaseWaitMs: 10000,
    onBlockClose: () => {
      throw new Error("close failed");
    },
  });
  const failedLease = await failing.launch(failing.backend);
  await failedLease.release();
  assert.equal(failing.waits[0].signal.aborted, false);

  await assert.rejects(
    failing.backend.close(failedLease.handle, "explicit_cleanup"),
    /close failed/,
  );
  assert.equal(failing.waits[0].signal.aborted, true);

  failing.waits[0].finish({ exit_code: 0 });
  await delay(10);
  assert.equal(failing.closeCalls, 1);
  assert.deepEqual(failing.closed, []);

  // Releasing a lease while explicit block close is already in flight must not
  // leave a post-release watcher behind to issue a duplicate block close.
  let duringCloseStarted;
  let releaseDuringClose;
  const duringClosePending = new Promise((resolve) => {
    duringCloseStarted = resolve;
  });
  const duringCloseGate = new Promise((resolve) => {
    releaseDuringClose = resolve;
  });
  const releasedDuringClose = fakeRexTransport({
    releaseWaitMs: 10000,
    onBlockClose: () => {
      duringCloseStarted();
      return duringCloseGate;
    },
  });
  const activeLease = await releasedDuringClose.launch(
    releasedDuringClose.backend,
  );
  const activeId = activeLease.handle.surface.id;
  const activeClose = releasedDuringClose.backend.close(
    activeLease.handle,
    "explicit_cleanup",
  );
  await duringClosePending;
  await activeLease.release();
  releaseDuringClose();
  await activeClose;
  assert.equal(releasedDuringClose.waits[0].signal.aborted, true);

  releasedDuringClose.waits[0].finish({ exit_code: 0 });
  await delay(10);
  assert.equal(releasedDuringClose.closeCalls, 1);
  assert.deepEqual(releasedDuringClose.closed, [activeId]);
});

test("Rex aborts immediately on release after a non-zero exit or while another observer remains", async () => {
  const exitedFake = fakeRexTransport({ releaseWaitMs: 10000 });
  const exitedLease = await exitedFake.launch(exitedFake.backend);
  const events = exitedLease.events[Symbol.asyncIterator]();
  exitedFake.waits[0].finish({ exit_code: 7 });
  const exitEvent = (await events.next()).value;
  assert.equal(exitEvent.type, "exited");
  assert.equal(exitEvent.status, 7);

  await exitedLease.release();
  assert.equal(exitedFake.waits[0].signal.aborted, true);
  assert.deepEqual(exitedFake.closed, []);
  assert.equal(exitedFake.blocks.has(exitedLease.handle.surface.id), true);

  const sharedFake = fakeRexTransport({ releaseWaitMs: 10000 });
  const first = await sharedFake.launch(sharedFake.backend);
  const second = await sharedFake.backend.reattach(first.handle);
  assert.equal(second.status, "present");

  await first.release();
  assert.equal(sharedFake.waits[0].signal.aborted, true);
  assert.equal(sharedFake.waits[1].signal.aborted, false);

  await second.lease.release();
  sharedFake.waits[1].finish({ exit_code: 0 });
  await delay(10);
  assert.deepEqual(sharedFake.closed, [first.handle.surface.id]);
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

  for (const status of [0, 7]) {
    const lease = await again.launch({
      command: "/bin/sh",
      args: [
        "-c",
        'sleep 0.2; printf "after-release-%s\\n" "$1"; exit "$1"',
        "child",
        String(status),
      ],
      cwd: process.cwd(),
      environment: {},
      signal: new AbortController().signal,
      label: `rex-post-release-${status}`,
    });
    const { handle } = lease;
    await lease.release();

    let present = true;
    let lastExit = null;
    for (let i = 0; i < 60; i += 1) {
      try {
        const info = JSON.parse(
          await rex(
            "block",
            "call",
            "-s",
            session,
            "-b",
            handle.surface.id,
            "process",
          ),
        );
        lastExit = info.last_exit ?? null;
        if (status !== 0 && lastExit) break;
      } catch (error) {
        if (error?.code === 3) {
          present = false;
          break;
        }
        throw error;
      }
      await delay(50);
    }

    if (status === 0) {
      assert.equal(present, false, "post-release exit 0 closes its block");
      assert.equal((await again.reattach(handle)).status, "gone");
    } else {
      assert.equal(present, true, "post-release non-zero exit keeps its block");
      assert.equal(lastExit?.exit_code, 7);
      const retained = await again.reattach(handle);
      assert.equal(retained.status, "present");
      t.after(() => retained.lease.release());
      assert.match(
        await rex("capture", "-s", session, "-b", handle.surface.id, "--trim"),
        /after-release-7/,
      );
      await again.close(handle, "explicit_cleanup");
      assert.equal((await again.reattach(handle)).status, "gone");
    }
  }
  assert.equal(
    JSON.parse(await rex("session", "inspect", session, "--json"))
      .active_window_id,
    setup.initial_windows[0].window_id,
  );
});
