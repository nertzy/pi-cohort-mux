/**
 * Production Rex smoke: the real backend against a real Rex server,
 * in both placements. Opt-in (PI_COHORT_MUX_PRODUCTION_REX_SMOKE=1)
 * and skipped without a `rex` binary.
 *
 * Isolation: each test starts its own `rex server run` bound to a temporary
 * Unix socket and state directory, so it never reaches the user's server.
 * Every inherited REX_* variable is removed from what it spawns, and it stops
 * only the server process it started.
 */
import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import createRexExecutionBackend from "pi-cohort-mux-rex/execution-backend";

const execFile = promisify(execFileCallback);
const DEADLINE_MS = 30_000;

async function rexVersion() {
  try {
    return (await execFile("rex", ["version"])).stdout.trim();
  } catch {
    return undefined;
  }
}

const skip =
  process.env.PI_COHORT_MUX_PRODUCTION_REX_SMOKE !== "1"
    ? "opt-in: set PI_COHORT_MUX_PRODUCTION_REX_SMOKE=1"
    : (await rexVersion())
      ? false
      : "rex not on PATH";

function isolatedEnv(root, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.startsWith("REX_")) delete env[key];
  return {
    ...env,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_RUNTIME_DIR: join(root, "run"),
    ...extra,
  };
}

async function until(predicate, what, timeout = DEADLINE_MS) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Start an isolated Rex server and a session standing in for the caller. */
async function startServer(t) {
  // Short: macOS caps Unix socket paths near 104 bytes.
  const root = await mkdtemp("/tmp/pcmr-");
  const socketPath = join(root, "rex.sock");
  const endpoint = `unix://${socketPath}`;
  const serverEnv = isolatedEnv(root);
  const clientEnv = isolatedEnv(root, { REX_SERVER: endpoint });
  const cli = async (...args) =>
    (
      await execFile("rex", ["--autostart=false", ...args], {
        env: clientEnv,
        timeout: DEADLINE_MS,
      })
    ).stdout;

  let stderr = "";
  const server = spawn(
    "rex",
    [
      "server",
      "run",
      "--listen",
      endpoint,
      "--state-dir",
      join(root, "state"),
      "--restore=false",
      "--no-fs",
    ],
    { env: serverEnv, cwd: root, stdio: ["ignore", "ignore", "pipe"] },
  );
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let sessionId;
  t.after(async () => {
    if (sessionId) await cli("kill", sessionId).catch(() => {});
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      const exited = await Promise.race([
        once(server, "exit").then(() => true),
        sleep(5_000, false, { ref: false }),
      ]);
      if (!exited && server.exitCode === null && server.signalCode === null) {
        server.kill("SIGKILL");
        await once(server, "exit").catch(() => {});
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  await until(async () => {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(
        `isolated rex server exited early (${server.exitCode ?? server.signalCode}): ${stderr}`,
      );
    }
    if (!(await exists(socketPath))) return false;
    try {
      const status = JSON.parse(await cli("server", "status", "--json"));
      return status.endpoint === endpoint;
    } catch {
      return false;
    }
  }, `the isolated rex server (stderr: ${stderr})`);

  const created = JSON.parse(
    await cli("new", "smoke", "--shell=none", "--json", "--", "/bin/cat"),
  );
  sessionId = created.session_id;
  return {
    root,
    endpoint,
    clientEnv,
    cli,
    sessionId,
    windowId: created.initial_windows[0].window_id,
    callerBlockId: created.initial_windows[0].block_ids[0],
  };
}

function backendFor(rex, placement) {
  return createRexExecutionBackend({
    env: { ...rex.clientEnv, REX_BLOCK: rex.callerBlockId },
    placement,
  });
}

/** A child that records what it ran with, prints output, and exits (or lingers). */
function childRequest(
  rex,
  sentinel,
  {
    exitCode = 0,
    delayMs = 200,
    linger = false,
    gateFile = "",
    output = "",
  } = {},
) {
  const wait = gateFile
    ? `const check = () => {
        if (fs.existsSync(${JSON.stringify(gateFile)})) {
          process.exit(${exitCode});
        }
        setTimeout(check, 20);
      };
      check();`
    : `setTimeout(() => process.exit(${exitCode}), ${linger ? 600_000 : delayMs});`;
  const sentinelTmp = `${sentinel}.tmp`;
  const script = `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(sentinelTmp)}, JSON.stringify({
      cwd: process.cwd(),
      probe: process.env.PROBE,
      block: process.env.REX_BLOCK,
    }));
    fs.renameSync(${JSON.stringify(sentinelTmp)}, ${JSON.stringify(sentinel)});
    ${output ? `process.stdout.write(${JSON.stringify(`${output}\n`)});` : ""}
    ${wait}
  `;
  return {
    command: process.execPath,
    args: ["-e", script],
    cwd: rex.root,
    environment: {
      PROBE: "value with spaces",
      REX_BLOCK: "parent-must-not-win",
    },
    runId: "smoke-run",
    childId: "smoke-child",
    signal: new AbortController().signal,
    awareness: { title: "smoke" },
  };
}

async function nextEvent(iterator, timeout = DEADLINE_MS) {
  const result = await Promise.race([
    iterator.next(),
    sleep(timeout, undefined, { ref: false }).then(() => {
      throw new Error("no lease event within the deadline");
    }),
  ]);
  return result.value;
}

const windowBlocks = (window) =>
  window.layers.flatMap((layer) => layer.blocks.map((block) => block.block_id));

async function inspectSession(rex) {
  return JSON.parse(
    await rex.cli("session", "inspect", rex.sessionId, "--json"),
  );
}

/** Read-only check that treats only Rex's not-found exit code (3) as absent. */
async function blockAbsent(rex, blockId) {
  try {
    await rex.cli(
      "block",
      "call",
      "-s",
      rex.sessionId,
      "-b",
      blockId,
      "process",
    );
    return false;
  } catch (error) {
    if (error?.code === 3) return true;
    throw error;
  }
}

for (const placement of ["tab", "split"]) {
  test(`production rex (${placement}): launch → piped env in cwd → exit 0 closes block without displacing caller`, {
    skip,
  }, async (t) => {
    const rex = await startServer(t);
    const backend = backendFor(rex, placement);
    const detection = await backend.detect();
    assert.equal(detection.available, true, detection.reason);
    assert.ok(detection.version);

    const before = await inspectSession(rex);
    const sentinel = join(rex.root, `${placement}-ok.json`);
    const gateFile = join(rex.root, `${placement}-go`);
    const lease = await backend.launch(
      childRequest(rex, sentinel, { exitCode: 0, gateFile }),
    );
    t.after(() => lease.release());
    assert.equal(lease.handle.backend, "rex");
    const handle = JSON.parse(JSON.stringify(lease.handle));

    const ran = await until(
      async () => JSON.parse(await readFile(sentinel, "utf8").catch(() => "0")),
      "the child to run",
    );
    assert.deepEqual(ran, {
      cwd: await realpath(rex.root),
      probe: "value with spaces",
      block: handle.surface.id,
    });

    const during = await inspectSession(rex);
    assert.equal(during.active_window_id, rex.windowId);
    const callerWindow = during.windows.find(
      (window) => window.window_id === rex.windowId,
    );
    assert.equal(callerWindow?.focused_block_id, rex.callerBlockId);
    if (placement === "split") {
      assert.equal(during.windows.length, 1);
      const blocks = windowBlocks(callerWindow);
      assert.equal(blocks.length, 2);
      assert.ok(blocks.includes(handle.surface.id));
    } else {
      assert.equal(during.windows.length, 2);
      assert.ok(
        during.windows.some(
          (window) =>
            window.window_id !== rex.windowId &&
            windowBlocks(window).includes(handle.surface.id),
        ),
      );
    }

    const events = lease.events[Symbol.asyncIterator]();
    await writeFile(gateFile, "go");
    const exited = await nextEvent(events);
    assert.deepEqual([exited.type, exited.status], ["exited", 0]);
    const closed = await nextEvent(events);
    assert.deepEqual([closed.type, closed.requested], ["surface_closed", true]);

    assert.deepEqual(await backend.reattach(handle), { status: "gone" });
    await backend.close(handle, "explicit_cleanup");

    const after = await inspectSession(rex);
    assert.equal(after.active_window_id, before.active_window_id);
    assert.deepEqual(after.windows, before.windows);
  });

  test(`production rex (${placement}): non-zero exit retains block and output across release until close()`, {
    skip,
  }, async (t) => {
    const rex = await startServer(t);
    const backend = backendFor(rex, placement);
    const sentinel = join(rex.root, `${placement}-fail.json`);
    const lease = await backend.launch(
      childRequest(rex, sentinel, { exitCode: 7, output: "retained-output" }),
    );
    t.after(() => lease.release());
    const handle = JSON.parse(JSON.stringify(lease.handle));

    const events = lease.events[Symbol.asyncIterator]();
    const exited = await nextEvent(events);
    assert.deepEqual([exited.type, exited.status], ["exited", 7]);

    await lease.release();
    const reattached = await backend.reattach(handle);
    assert.equal(reattached.status, "present");
    t.after(() => reattached.lease.release());

    assert.match(
      await rex.cli(
        "capture",
        "-s",
        rex.sessionId,
        "-b",
        handle.surface.id,
        "--trim",
      ),
      /retained-output/,
    );

    await backend.close(handle, "explicit_cleanup");
    assert.deepEqual(await backend.reattach(handle), { status: "gone" });
    await backend.close(handle, "explicit_cleanup");
  });

  test(`production rex (${placement}): close() ends a running child's block, requested`, {
    skip,
  }, async (t) => {
    const rex = await startServer(t);
    const backend = backendFor(rex, placement);
    const sentinel = join(rex.root, `${placement}-linger.json`);
    const lease = await backend.launch(
      childRequest(rex, sentinel, { linger: true }),
    );
    t.after(() => lease.release());
    await until(() => exists(sentinel), "the lingering child to start");

    const events = lease.events[Symbol.asyncIterator]();
    await backend.close(lease.handle, "explicit_cleanup");
    const closed = await nextEvent(events);
    assert.deepEqual([closed.type, closed.requested], ["surface_closed", true]);
    assert.deepEqual(await backend.reattach(lease.handle), { status: "gone" });
    await backend.close(lease.handle, "explicit_cleanup");
  });
}

test("production rex: released child closes block on exit 0 and retains block on non-zero exit", {
  skip,
}, async (t) => {
  const rex = await startServer(t);
  const backend = backendFor(rex, "tab");

  for (const exitCode of [0, 7]) {
    const sentinel = join(rex.root, `post-release-${exitCode}.json`);
    const gateFile = join(rex.root, `post-release-${exitCode}.go`);
    const lease = await backend.launch(
      childRequest(rex, sentinel, {
        exitCode,
        gateFile,
        output: `after-release-${exitCode}`,
      }),
    );
    const handle = JSON.parse(JSON.stringify(lease.handle));
    await until(() => exists(sentinel), "the child to start before release");
    await lease.release();
    await writeFile(gateFile, "go");

    if (exitCode === 0) {
      await until(
        () => blockAbsent(rex, handle.surface.id),
        "post-release exit 0 to close its block",
      );
      assert.deepEqual(await backend.reattach(handle), { status: "gone" });
    } else {
      const lastExit = await until(async () => {
        const info = JSON.parse(
          await rex.cli(
            "block",
            "call",
            "-s",
            rex.sessionId,
            "-b",
            handle.surface.id,
            "process",
          ),
        );
        return info.last_exit ?? null;
      }, "post-release non-zero exit to record last_exit");
      assert.equal(lastExit.exit_code, 7);
      const reattached = await backend.reattach(handle);
      assert.equal(reattached.status, "present");
      t.after(() => reattached.lease.release());
      assert.match(
        await rex.cli(
          "capture",
          "-s",
          rex.sessionId,
          "-b",
          handle.surface.id,
          "--trim",
        ),
        /after-release-7/,
      );
      await backend.close(handle, "explicit_cleanup");
      assert.deepEqual(await backend.reattach(handle), { status: "gone" });
    }
  }
});
