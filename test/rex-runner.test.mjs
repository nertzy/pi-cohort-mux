import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import createRexBackend from "pi-cohort-mux-rex/execution-backend";
import {
  parseRunnerArgs,
  RunnerUsageError,
  runCli,
  runInRex,
  selectRunnerEnvironment,
} from "pi-cohort-mux-rex/runner";

const exec = promisify(execFile);
const CLI_PATH = fileURLToPath(
  new URL("../packages/pi-cohort-mux-rex/src/cli.js", import.meta.url),
);

function fakeRexTransport({ onLaunch, onBlockClose } = {}) {
  const parent = `block:${randomUUID()}`;
  const session = `session:${randomUUID()}`;
  const blocks = new Map();
  const closed = [];
  const waits = [];
  const calls = [];
  let lastFifoText = null;
  let lastRunArgs = null;

  const run = async (args, { signal } = {}) => {
    calls.push([...args]);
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
      lastRunArgs = [...args];
      const id = `block:${randomUUID()}`;
      lastFifoText = await readFile(args[args.indexOf("--") + 3], "utf8");
      blocks.set(id, { lastExit: null });
      if (onLaunch)
        await onLaunch({ id, args: lastRunArgs, fifo: lastFifoText });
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
      let rejectExit;
      const wait = {
        id,
        signal,
        finish(exit) {
          block.lastExit = exit;
          resolveExit(exit);
        },
        closeExternally() {
          blocks.delete(id);
          rejectExit(Object.assign(new Error("not found"), { code: 3 }));
        },
      };
      waits.push(wait);
      return new Promise((resolve, reject) => {
        rejectExit = reject;
        const onAbort = () => reject(signal.reason);
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        resolveExit = (exit) => {
          signal?.removeEventListener("abort", onAbort);
          const stdout = JSON.stringify(exit);
          if (exit.exit_code === 0) resolve(stdout);
          else reject(Object.assign(new Error("child failed"), { stdout }));
        };
      });
    }
    if (cmd === "block" && verb === "call") {
      return JSON.stringify({ last_exit: block.lastExit });
    }
    if (cmd === "block" && verb === "close") {
      if (onBlockClose) await onBlockClose(id);
      blocks.delete(id);
      closed.push(id);
      return "";
    }
    throw new Error(`unexpected command ${cmd}`);
  };

  return {
    parent,
    session,
    run,
    blocks,
    closed,
    waits,
    calls,
    get lastFifoText() {
      return lastFifoText;
    },
    get lastRunArgs() {
      return lastRunArgs;
    },
  };
}

test("parseRunnerArgs parses flags, defaults, and -- separator", () => {
  const parsed = parseRunnerArgs(
    [
      "--label",
      "worker:metrics",
      "--cwd=/tmp/work",
      "--placement",
      "split",
      "--keep-open",
      "--timeout",
      "45.5",
      "--pass-env",
      "FOO",
      "--pass-env=BAR",
      "--unset-env",
      "BAZ",
      "--json",
      "--",
      "/bin/echo",
      "--keep-open",
      "hi",
    ],
    { cwd: "/fallback", env: {} },
  );

  assert.equal(parsed.help, false);
  assert.equal(parsed.label, "worker:metrics");
  assert.equal(parsed.cwd, "/tmp/work");
  assert.equal(parsed.placement, "split");
  assert.equal(parsed.keepOpen, true);
  assert.equal(parsed.timeoutMs, 45500);
  assert.deepEqual(parsed.passEnv, ["FOO", "BAR"]);
  assert.deepEqual(parsed.unsetEnv, ["BAZ"]);
  assert.equal(parsed.json, true);
  assert.equal(parsed.command, "/bin/echo");
  assert.deepEqual(parsed.args, ["--keep-open", "hi"]);
});

test("parseRunnerArgs stops scanning options at first positional command", () => {
  const parsed = parseRunnerArgs(
    ["--label", "check", "ruby", "-e", "puts 1", "--json"],
    { cwd: "/cwd", env: { PI_COHORT_MUX_REX_PLACEMENT: "split" } },
  );
  assert.equal(parsed.placement, "split");
  assert.equal(parsed.json, false);
  assert.equal(parsed.command, "ruby");
  assert.deepEqual(parsed.args, ["-e", "puts 1", "--json"]);
});

test("parseRunnerArgs rejects invalid flags and missing command with RunnerUsageError", () => {
  assert.throws(() => parseRunnerArgs([]), RunnerUsageError);
  assert.throws(() => parseRunnerArgs(["--bogus", "true"]), RunnerUsageError);
  assert.throws(
    () => parseRunnerArgs(["--placement", "popup", "--", "true"]),
    RunnerUsageError,
  );
  assert.throws(
    () => parseRunnerArgs(["--timeout", "0", "--", "true"]),
    RunnerUsageError,
  );
  assert.throws(
    () => parseRunnerArgs(["--timeout", "abc", "--", "true"]),
    RunnerUsageError,
  );
  assert.throws(
    () => parseRunnerArgs(["--pass-env", "1BAD", "--", "true"]),
    RunnerUsageError,
  );
  assert.throws(() => parseRunnerArgs(["--label"]), RunnerUsageError);
});

test("selectRunnerEnvironment strips REX_*, honors unset, and handles unencodable shell vars", () => {
  const env = {
    REX_BLOCK: "block:00000000-0000-7000-8000-000000000001",
    REX_SESSION: "session:abc",
    CLEAN_VAR: "hello",
    DROP_ME: "secret",
    FZF_CTRL_R_OPTS: "  --reverse  ",
    MULTILINE: "line1\nline2",
    QUOTED: "'wrapped'",
  };

  const inherited = selectRunnerEnvironment(env, { unsetEnv: ["DROP_ME"] });
  assert.deepEqual(inherited, { CLEAN_VAR: "hello" });

  const picked = selectRunnerEnvironment(env, { passEnv: ["CLEAN_VAR"] });
  assert.deepEqual(picked, { CLEAN_VAR: "hello" });

  assert.throws(
    () => selectRunnerEnvironment(env, { passEnv: ["FZF_CTRL_R_OPTS"] }),
    /cannot encode environment variable FZF_CTRL_R_OPTS/,
  );
});

test("createRexExecutionBackend keepOpen leaves exit 0 block open", async () => {
  const fake = fakeRexTransport();
  const backend = createRexBackend({
    env: { REX_BLOCK: fake.parent },
    run: fake.run,
    keepOpen: true,
    releaseWaitMs: 0,
  });

  const lease = await backend.launch({
    command: "/bin/true",
    args: [],
    cwd: process.cwd(),
    environment: {},
    signal: new AbortController().signal,
  });
  const id = lease.handle.surface.id;
  fake.waits[0].finish({ exit_code: 0 });
  const events = [];
  for await (const ev of lease.events) {
    events.push(ev);
    if (ev.type === "exited") break;
  }
  await lease.release();

  assert.equal(events[0].type, "exited");
  assert.equal(events[0].status, 0);
  assert.equal(fake.closed.length, 0);
  assert.equal(fake.blocks.has(id), true);
});

test("runInRex auto-closes on exit 0 and delivers secrets only via FIFO", async () => {
  const fake = fakeRexTransport();
  const secret = `tok-${randomUUID()}`;
  const runPromise = runInRex(
    {
      command: "/bin/true",
      args: ["--flag"],
      cwd: "/tmp",
      label: "worker:metrics",
      placement: "split",
      keepOpen: false,
      timeoutMs: null,
      env: {
        REX_BLOCK: fake.parent,
        SECRET_TOKEN: secret,
        SKIP_ME: "gone",
        FZF_CTRL_R_OPTS: " --height=40% ",
      },
      passEnv: [],
      unsetEnv: ["SKIP_ME"],
    },
    { run: fake.run },
  );

  while (fake.waits.length === 0) await delay(5);
  fake.waits[0].finish({ exit_code: 0 });
  const result = await runPromise;

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.keptOpen, false);
  assert.equal(result.placement, "split");
  assert.equal(fake.closed.length, 1);
  assert.equal(fake.closed[0], result.blockId);
  assert.equal(fake.blocks.size, 0);

  // Label, cwd, placement reach rex run; secrets stay strictly in FIFO.
  assert.ok(fake.lastRunArgs.includes("--label"));
  assert.equal(
    fake.lastRunArgs[fake.lastRunArgs.indexOf("--label") + 1],
    "worker:metrics",
  );
  assert.equal(fake.lastRunArgs[fake.lastRunArgs.indexOf("-c") + 1], "/tmp");
  assert.ok(fake.lastRunArgs.includes("--split=right"));
  assert.equal(fake.lastRunArgs.join(" ").includes(secret), false);
  assert.ok(fake.lastFifoText.includes(`SECRET_TOKEN=${secret}\n`));
  assert.equal(fake.lastFifoText.includes("SKIP_ME="), false);
});

test("runInRex keeps block open on exit 0 with keepOpen: true", async () => {
  const fake = fakeRexTransport();
  const runPromise = runInRex(
    {
      command: "/bin/true",
      args: [],
      cwd: "/tmp",
      label: "keep-me",
      placement: "tab",
      keepOpen: true,
      timeoutMs: null,
      env: { REX_BLOCK: fake.parent },
    },
    { run: fake.run },
  );

  while (fake.waits.length === 0) await delay(5);
  fake.waits[0].finish({ exit_code: 0 });
  const result = await runPromise;

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.keptOpen, true);
  assert.equal(fake.closed.length, 0);
  assert.equal(fake.blocks.size, 1);
});

test("runInRex keeps block open on non-zero exit and signal exit", async () => {
  const fake = fakeRexTransport();
  const p1 = runInRex(
    {
      command: "/bin/false",
      args: [],
      cwd: "/tmp",
      label: "fail-test",
      placement: "tab",
      keepOpen: false,
      timeoutMs: null,
      env: { REX_BLOCK: fake.parent },
    },
    { run: fake.run },
  );
  while (fake.waits.length === 0) await delay(5);
  fake.waits[0].finish({ exit_code: 3 });
  const r1 = await p1;

  assert.equal(r1.ok, false);
  assert.equal(r1.exitCode, 3);
  assert.equal(r1.keptOpen, true);
  assert.equal(fake.closed.length, 0);

  const p2 = runInRex(
    {
      command: "/bin/false",
      args: [],
      cwd: "/tmp",
      label: "sig-test",
      placement: "tab",
      keepOpen: false,
      timeoutMs: null,
      env: { REX_BLOCK: fake.parent },
    },
    { run: fake.run },
  );
  while (fake.waits.length < 2) await delay(5);
  fake.waits[1].finish({ exit_code: null });
  const r2 = await p2;

  assert.equal(r2.ok, false);
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.keptOpen, true);
  assert.equal(fake.closed.length, 0);
});

test("runInRex closes Rex block cleanly on timeout (exit 124)", async () => {
  const fake = fakeRexTransport();
  const result = await runInRex(
    {
      command: "/bin/sleep",
      args: ["60"],
      cwd: "/tmp",
      label: "slow-job",
      placement: "tab",
      keepOpen: true,
      timeoutMs: 40,
      env: { REX_BLOCK: fake.parent },
    },
    { run: fake.run },
  );

  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 124);
  assert.equal(result.keptOpen, false);
  assert.equal(fake.closed.length, 1);
  assert.equal(fake.blocks.size, 0);
});

test("runInRex closes Rex block cleanly on AbortSignal cancellation", async () => {
  const fake = fakeRexTransport();
  const controller = new AbortController();
  const runPromise = runInRex(
    {
      command: "/bin/sleep",
      args: ["60"],
      cwd: "/tmp",
      label: "cancel-job",
      placement: "tab",
      keepOpen: false,
      timeoutMs: null,
      env: { REX_BLOCK: fake.parent },
      signal: controller.signal,
    },
    { run: fake.run },
  );

  while (fake.waits.length === 0) await delay(5);
  controller.abort(new Error("SIGTERM"));
  const result = await runPromise;

  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(result.keptOpen, false);
  assert.equal(fake.closed.length, 1);
  assert.equal(fake.blocks.size, 0);
});

test("runInRex reports exit 1 if Rex block is closed externally before exit", async () => {
  const fake = fakeRexTransport();
  const runPromise = runInRex(
    {
      command: "/bin/sleep",
      args: ["60"],
      cwd: "/tmp",
      label: "closed-early",
      placement: "tab",
      keepOpen: false,
      timeoutMs: null,
      env: { REX_BLOCK: fake.parent },
    },
    { run: fake.run },
  );

  while (fake.waits.length === 0) await delay(5);
  fake.waits[0].closeExternally();
  const result = await runPromise;

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.keptOpen, false);
  assert.match(result.error, /closed before reporting/i);
});

test("runCli formats --json output and maps SIGTERM/SIGINT exit codes", async () => {
  const fake = fakeRexTransport();
  const out = [];
  const err = [];
  const fakeProc = {
    listeners: new Map(),
    on(sig, fn) {
      this.listeners.set(sig, fn);
    },
    off(sig) {
      this.listeners.delete(sig);
    },
  };

  const p = runCli(
    ["--label", "sigterm-cli", "--json", "--", "/bin/sleep", "60"],
    {
      env: { REX_BLOCK: fake.parent },
      cwd: "/tmp",
      run: fake.run,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      signalTarget: fakeProc,
    },
  );

  while (fake.waits.length === 0) await delay(5);
  fakeProc.listeners.get("SIGTERM")();
  const code = await p;

  assert.equal(code, 143);
  assert.equal(fake.closed.length, 1);
  const parsed = JSON.parse(out.join(""));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, 143);
  assert.equal(parsed.signal, "SIGTERM");
  assert.equal(parsed.keptOpen, false);
  assert.equal(err.length, 0);
});

test("cli.js handles --help, usage errors, and missing REX_BLOCK", async () => {
  const help = await exec(process.execPath, [CLI_PATH, "--help"]);
  assert.match(help.stdout, /Usage:/);

  await assert.rejects(
    exec(process.execPath, [CLI_PATH, "--unknown-flag"]),
    (err) => err.code === 2 && /unknown option/i.test(err.stderr),
  );

  await assert.rejects(
    exec(process.execPath, [CLI_PATH, "--json", "--", "/bin/true"], {
      env: { PATH: process.env.PATH },
    }),
    (err) => {
      if (err.code !== 1) return false;
      const body = JSON.parse(err.stdout);
      return (
        body.ok === false &&
        body.blockId === null &&
        /REX_BLOCK/.test(body.error)
      );
    },
  );
});

test("live Rex CLI smoke: exit 0 auto-close, --keep-open, non-zero keep-open, and --timeout teardown", {
  skip: process.env.PI_COHORT_MUX_PRODUCTION_REX_SMOKE !== "1",
}, async (t) => {
  const { mkdtemp, rm, stat } = await import("node:fs/promises");
  const { once } = await import("node:events");
  const { spawn } = await import("node:child_process");

  // Short path: macOS caps Unix socket paths near 104 bytes.
  const root = await mkdtemp("/tmp/pcmr-cli-");
  const socketPath = path.join(root, "rex.sock");
  const endpoint = `unix://${socketPath}`;
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith("REX_")) delete cleanEnv[k];
  }
  const serverEnv = {
    ...cleanEnv,
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_RUNTIME_DIR: path.join(root, "run"),
  };
  const clientEnv = { ...serverEnv, REX_SERVER: endpoint };
  const cli = async (...args) =>
    (
      await exec("rex", ["--autostart=false", ...args], {
        env: clientEnv,
        timeout: 10000,
      })
    ).stdout;

  const server = spawn(
    "rex",
    [
      "server",
      "run",
      "--listen",
      endpoint,
      "--state-dir",
      path.join(root, "state"),
      "--restore=false",
      "--no-fs",
    ],
    { env: serverEnv, cwd: root, stdio: "ignore" },
  );

  let sessionId = null;
  t.after(async () => {
    if (sessionId) await cli("kill", sessionId).catch(() => {});
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      await Promise.race([once(server, "exit"), delay(3000)]);
    }
    await rm(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const up = await stat(socketPath).then(
      () => true,
      () => false,
    );
    if (up) {
      try {
        const status = JSON.parse(await cli("server", "status", "--json"));
        if (status.endpoint === endpoint) break;
      } catch {
        // retry
      }
    }
    await delay(50);
  }

  const created = JSON.parse(
    await cli("new", "smoke", "--shell=none", "--json", "--", "/bin/cat"),
  );
  sessionId = created.session_id;
  const parentBlock = created.initial_windows?.[0]?.block_ids?.[0];
  assert.ok(parentBlock, "failed to create caller session block");
  const childEnv = { ...clientEnv, REX_BLOCK: parentBlock };

  // 1. Exit 0 auto-closes
  const okOut = JSON.parse(
    (
      await exec(
        process.execPath,
        [CLI_PATH, "--label", "smoke-ok", "--json", "--", "/usr/bin/true"],
        { env: childEnv, timeout: 15000 },
      )
    ).stdout,
  );
  assert.equal(okOut.ok, true);
  assert.equal(okOut.exitCode, 0);
  assert.equal(okOut.keptOpen, false);
  await assert.rejects(
    cli("block", "inspect", "-s", sessionId, okOut.blockId, "--json"),
  );

  // 2. --keep-open preserves block on exit 0
  const keptOut = JSON.parse(
    (
      await exec(
        process.execPath,
        [
          CLI_PATH,
          "--label",
          "smoke-kept",
          "--keep-open",
          "--json",
          "--",
          "/usr/bin/true",
        ],
        { env: childEnv, timeout: 15000 },
      )
    ).stdout,
  );
  assert.equal(keptOut.ok, true);
  assert.equal(keptOut.keptOpen, true);
  await cli("block", "inspect", "-s", sessionId, keptOut.blockId, "--json");

  // 3. Non-zero exit keeps block open and propagates exit status
  let failBody = null;
  await assert.rejects(
    exec(
      process.execPath,
      [
        CLI_PATH,
        "--label",
        "smoke-fail",
        "--json",
        "--",
        "/bin/sh",
        "-c",
        "exit 7",
      ],
      { env: childEnv, timeout: 15000 },
    ),
    (err) => {
      failBody = JSON.parse(err.stdout);
      return err.code === 7 && failBody.keptOpen === true;
    },
  );
  await cli("block", "inspect", "-s", sessionId, failBody.blockId, "--json");

  // 4. Timeout closes block cleanly (exit 124)
  let timeoutBody = null;
  await assert.rejects(
    exec(
      process.execPath,
      [
        CLI_PATH,
        "--label",
        "smoke-timeout",
        "--timeout",
        "1",
        "--json",
        "--",
        "/bin/sleep",
        "30",
      ],
      { env: childEnv, timeout: 15000 },
    ),
    (err) => {
      timeoutBody = JSON.parse(err.stdout);
      return (
        err.code === 124 &&
        timeoutBody.timedOut === true &&
        timeoutBody.keptOpen === false
      );
    },
  );
  await assert.rejects(
    cli("block", "inspect", "-s", sessionId, timeoutBody.blockId, "--json"),
  );
});
