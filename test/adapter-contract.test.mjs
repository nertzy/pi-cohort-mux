/**
 * Cross-adapter behavioral contract lint.
 *
 * Every adapter package under `packages/pi-cohort-mux-*` must appear in
 * `ADAPTER_CONTRACTS` below and pass the shared `registerMuxAdapterContract`
 * suite. Adding a new adapter package without wiring it here fails the
 * completeness check immediately.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCmuxBackend } from "../packages/pi-cohort-mux-cmux/src/cmux-backend.js";
import createHerdrBackend from "../packages/pi-cohort-mux-herdr/src/herdr-backend.js";
import createHerdrCoreBackend from "../packages/pi-cohort-mux-herdr-core/src/herdr-core-backend.js";
import createRexBackend from "../packages/pi-cohort-mux-rex/src/rex-backend.js";
import { createMethod, createParams } from "./fixtures/cmux-launch.mjs";
import { startFakeHerdr } from "./fixtures/fake-herdr/server.mjs";
import { startFakeHerdrCore } from "./fixtures/fake-herdr-core/server.mjs";
import { registerMuxAdapterContract } from "./support/mux-contract.mjs";

const PACKAGES_DIR = fileURLToPath(new URL("../packages", import.meta.url));

// ─── cmux fixture (executes the real surface-launch.sh EXIT trap) ─────────────

class FakeCmuxEventsChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    this._killed = false;
    setImmediate(() => {
      if (!this._killed) {
        this.stdout.push(
          `${JSON.stringify({
            type: "ack",
            subscription_id: "contract-sub",
            version: 1,
          })}\n`,
        );
      }
    });
  }

  emitEvent(event) {
    if (!this._killed) this.stdout.push(`${JSON.stringify(event)}\n`);
  }

  kill(signal) {
    if (this._killed) return;
    this._killed = true;
    setImmediate(() => {
      this.stdout.push(null);
      this.stderr.push(null);
      this.emit("exit", 0, signal ?? "SIGTERM");
      this.emit("close", 0, signal ?? "SIGTERM");
    });
  }
}

async function setupCmux(t) {
  const dir = await mkdtemp(join(tmpdir(), "cmux-contract-"));
  const socketPath = join(dir, "cmux.sock");
  const fakeCli = join(dir, "fake-cmux");
  const surfaces = new Map();
  const panes = new Map();
  const subscribers = new Set();
  const spawnedChildren = new Set();
  const triggerFiles = new Map();
  const workspaceRef = "workspace:1";
  const workspaceId = "ws-id-parent";
  let nextNum = 1;

  const removeSurface = (surfaceRef) => {
    const entry = surfaces.get(surfaceRef);
    if (!entry) return false;
    panes.get(entry.paneRef)?.surfaceRefs.delete(surfaceRef);
    surfaces.delete(surfaceRef);
    for (const sub of subscribers) {
      sub.emitEvent({
        type: "surface.closed",
        workspace_ref: workspaceRef,
        pane_ref: entry.paneRef,
        surface_ref: surfaceRef,
      });
    }
    return true;
  };

  // Tiny Unix socket so the real surface-launch.sh's `fake-cmux close-surface`
  // updates the stateful fake cmux server directly.
  const control = createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      const args = JSON.parse(buf.slice(0, idx));
      if (args[0] === "close-surface") {
        const sIdx = args.indexOf("--surface");
        if (sIdx >= 0) removeSurface(args[sIdx + 1]);
      }
      socket.end("ok\n");
    });
  });
  await new Promise((resolve) => control.listen(socketPath, resolve));

  await writeFile(
    fakeCli,
    `#!${process.execPath}
const net = require("node:net");
const sock = net.connect(${JSON.stringify(socketPath)});
sock.on("connect", () => sock.write(JSON.stringify(process.argv.slice(2)) + "\\n"));
sock.on("data", () => sock.end());
sock.on("error", () => process.exit(0));
`,
  );
  await chmod(fakeCli, 0o755);

  const prevWorkspaceId = process.env.CMUX_WORKSPACE_ID;
  const prevPlacement = process.env.PI_COHORT_MUX_CMUX_PLACEMENT;
  process.env.CMUX_WORKSPACE_ID = workspaceId;
  process.env.PI_COHORT_MUX_CMUX_PLACEMENT = "split";

  t.after(async () => {
    if (prevWorkspaceId === undefined) delete process.env.CMUX_WORKSPACE_ID;
    else process.env.CMUX_WORKSPACE_ID = prevWorkspaceId;
    if (prevPlacement === undefined)
      delete process.env.PI_COHORT_MUX_CMUX_PLACEMENT;
    else process.env.PI_COHORT_MUX_CMUX_PLACEMENT = prevPlacement;
    for (const child of spawnedChildren) {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await new Promise((resolve) => control.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  function snapshotFor(paneRef) {
    if (paneRef) {
      const pane = panes.get(paneRef);
      if (!pane) {
        throw Object.assign(new Error("not_found"), {
          stderr: "Error: not_found: Pane not found",
        });
      }
      return {
        workspace_id: workspaceId,
        workspace_ref: workspaceRef,
        pane_id: pane.paneId,
        pane_ref: paneRef,
        surfaces: [...pane.surfaceRefs].map((ref) => surfaces.get(ref).surface),
      };
    }
    return {
      workspace_id: workspaceId,
      workspace_ref: workspaceRef,
      pane_id: "pane-id-0",
      pane_ref: "pane:0",
      surfaces: [...surfaces.values()].map((entry) => entry.surface),
    };
  }

  async function execFile(_cli, args) {
    if (args[0] === "--version") return { stdout: "cmux 0.65.2\n", stderr: "" };
    if (args[0] === "capabilities") {
      return {
        stdout: `${JSON.stringify({ capabilities: ["events.v1"] })}\n`,
        stderr: "",
      };
    }
    if (createMethod(args)) {
      let paneRef;
      if (createMethod(args) === "pane.create") {
        paneRef = `pane:${nextNum}`;
        panes.set(paneRef, {
          paneId: `pane-id-${nextNum}`,
          surfaceRefs: new Set(),
        });
      } else {
        paneRef = createParams(args).pane_id;
        if (!panes.has(paneRef)) {
          throw Object.assign(new Error("not_found"), {
            stderr: "Error: not_found: Pane not found",
          });
        }
      }
      const n = nextNum++;
      const surfaceRef = `surface:${n}`;
      const surface = {
        id: `sf-id-${n}`,
        ref: surfaceRef,
        title: "contract",
        type: "terminal",
      };
      surfaces.set(surfaceRef, { paneRef, surface });
      panes.get(paneRef).surfaceRefs.add(surfaceRef);
      const pendingTrigger = triggerFiles.get("__next__");
      if (pendingTrigger) {
        triggerFiles.set(surfaceRef, pendingTrigger);
        triggerFiles.delete("__next__");
      }

      // Run the real surface-launch.sh initial_command inside this surface so
      // its EXIT trap exercises the genuine `close-surface` path.
      const cmd = createParams(args).initial_command;
      if (cmd) {
        const child = spawn("/bin/sh", ["-c", cmd], {
          env: {
            ...process.env,
            CMUX_SURFACE_ID: surfaceRef,
            CMUX_WORKSPACE_ID: workspaceRef,
          },
          stdio: "ignore",
        });
        spawnedChildren.add(child);
        child.once("exit", () => spawnedChildren.delete(child));
      }

      return {
        stdout: `${JSON.stringify({
          surface_ref: surfaceRef,
          pane_ref: paneRef,
          workspace_ref: workspaceRef,
        })}\n`,
        stderr: "",
      };
    }
    if (
      args[0] === "--id-format" &&
      args[1] === "both" &&
      args[2] === "list-pane-surfaces"
    ) {
      const paneIdx = args.indexOf("--pane");
      return {
        stdout: `${JSON.stringify(snapshotFor(paneIdx === -1 ? null : args[paneIdx + 1]))}\n`,
        stderr: "",
      };
    }
    if (args[0] === "close-surface") {
      const surfaceRef = args[args.indexOf("--surface") + 1];
      if (!removeSurface(surfaceRef)) {
        throw Object.assign(new Error("not_found"), {
          stderr: "Error: not_found: Surface not found",
        });
      }
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected fake cmux exec: ${args.join(" ")}`);
  }

  const backend = createCmuxBackend({
    cli: fakeCli,
    execFile,
    spawn: () => {
      const sub = new FakeCmuxEventsChild();
      subscribers.add(sub);
      sub.once("close", () => subscribers.delete(sub));
      return sub;
    },
    env: {
      ...process.env,
      CMUX_WORKSPACE_ID: workspaceId,
      PI_COHORT_MUX_CMUX_PLACEMENT: "split",
    },
  });

  const childWaitScript = [
    "const fs = require('node:fs');",
    "const file = process.argv[1];",
    "const timer = setInterval(() => {",
    "  if (fs.existsSync(file)) {",
    "    clearInterval(timer);",
    "    process.exit(Number(fs.readFileSync(file, 'utf8')));",
    "  }",
    "}, 15);",
  ].join(" ");

  return {
    backend,
    requestFor(label) {
      const trigger = join(dir, `exit-${label}-${randomUUID()}`);
      triggerFiles.set("__next__", trigger);
      return {
        runId: `contract-${label}`,
        childId: `child-${label}`,
        cwd: dir,
        command: process.execPath,
        args: ["-e", childWaitScript, trigger],
        environment: { CONTRACT_LABEL: label },
        signal: new AbortController().signal,
        awareness: { title: `contract-${label}` },
      };
    },
    isSurfacePresent: (handle) => surfaces.has(handle.data.surfaceRef),
    async triggerExit(handle, { exitCode }) {
      const trigger = triggerFiles.get(handle.data.surfaceRef);
      assert.ok(trigger, `missing trigger file for ${handle.data.surfaceRef}`);
      await writeFile(trigger, String(exitCode));
    },
  };
}

// ─── herdr fixture ────────────────────────────────────────────────────────────

async function setupHerdr(t) {
  const herdr = await startFakeHerdr();
  t.after(() => herdr.close());
  const backend = createHerdrBackend({ env: herdr.env, placement: "tab" });
  return {
    backend,
    isSurfacePresent: (handle) => herdr.panes.has(handle.data.paneId),
    triggerExit: (handle) => herdr.exit(handle.data.paneId),
  };
}

// ─── herdr-core fixture ───────────────────────────────────────────────────────

async function setupHerdrCore(t) {
  const core = await startFakeHerdrCore();
  t.after(() => core.close());
  const backend = createHerdrCoreBackend({
    env: core.env,
    placement: "hidden",
    releaseWaitMs: 2_000,
  });
  return {
    backend,
    isSurfacePresent: (handle) => core.terminals.has(handle.data.terminal),
    triggerExit: (handle, { exitCode }) =>
      core.exit(handle.data.terminal, { exitCode }),
  };
}

// ─── rex fixture ──────────────────────────────────────────────────────────────

async function setupRex() {
  const parent = `block:${randomUUID()}`;
  const session = `session:${randomUUID()}`;
  const blocks = new Map(); // id -> { exited: boolean, exitCode: number | null, waiters: Set }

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
      blocks.set(id, { exited: false, exitCode: null, waiters: new Set() });
      return JSON.stringify({ block_ids: [id] });
    }
    const id = args.includes("-b")
      ? args[args.indexOf("-b") + 1]
      : args[args.indexOf("-s") + 2];
    const state = blocks.get(id);
    if (!state) throw Object.assign(new Error("not found"), { code: 3 });
    if (cmd === "wait") {
      if (state.exited) return JSON.stringify({ exit_code: state.exitCode });
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject };
        state.waiters.add(entry);
        signal?.addEventListener(
          "abort",
          () => {
            state.waiters.delete(entry);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
    if (cmd === "block" && verb === "call") {
      return JSON.stringify({ last_exit: state.exitCode });
    }
    if (cmd === "block" && verb === "close") {
      blocks.delete(id);
      for (const waiter of state.waiters) {
        waiter.reject(Object.assign(new Error("not found"), { code: 3 }));
      }
      state.waiters.clear();
      return "";
    }
    throw new Error(`unexpected fake rex command: ${args.join(" ")}`);
  };

  const backend = createRexBackend({
    env: { REX_BLOCK: parent },
    run,
    releaseWaitMs: 2_000,
  });

  return {
    backend,
    isSurfacePresent: (handle) => blocks.has(handle.surface.id),
    triggerExit(handle, { exitCode }) {
      const state = blocks.get(handle.surface.id);
      assert.ok(state, `block ${handle.surface.id} already gone`);
      state.exited = true;
      state.exitCode = exitCode;
      for (const waiter of state.waiters) {
        waiter.resolve(JSON.stringify({ exit_code: exitCode }));
      }
      state.waiters.clear();
    },
  };
}

// ─── Registry + completeness lint ─────────────────────────────────────────────

const ADAPTER_CONTRACTS = [
  {
    packageName: "pi-cohort-mux-cmux",
    name: "cmux",
    retentionPolicy: "close-all",
    setup: setupCmux,
  },
  {
    packageName: "pi-cohort-mux-herdr",
    name: "herdr",
    retentionPolicy: "close-all",
    setup: setupHerdr,
  },
  {
    packageName: "pi-cohort-mux-herdr-core",
    name: "herdr-core",
    retentionPolicy: "keep-crashed",
    setup: setupHerdrCore,
  },
  {
    packageName: "pi-cohort-mux-rex",
    name: "rex",
    retentionPolicy: "keep-crashed",
    setup: setupRex,
  },
];

test("every adapter package under packages/pi-cohort-mux-* is covered by the shared behavioral contract", () => {
  const discovered = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && entry.name.startsWith("pi-cohort-mux-"),
    )
    .map((entry) => entry.name)
    .sort();
  const registered = ADAPTER_CONTRACTS.map((entry) => entry.packageName).sort();
  assert.deepEqual(
    registered,
    discovered,
    "Every packages/pi-cohort-mux-* adapter must register in ADAPTER_CONTRACTS with an explicit retentionPolicy",
  );
});

for (const spec of ADAPTER_CONTRACTS) {
  registerMuxAdapterContract({ test, ...spec });
}
