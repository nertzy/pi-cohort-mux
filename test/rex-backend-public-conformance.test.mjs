import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import createRexBackend from "pi-cohort-mux-rex/execution-backend";

const { registerExecutionBackendConformance, wrapWithConformanceHarness } =
  await createJiti(import.meta.url).import(
    "pi-cohort/execution-backend-testkit",
  );

// The public testkit owns the requests, including a synthetic cwd. Stand
// in for the Rex CLI only; the adapter still creates and delivers a real FIFO.
function transport() {
  const parent = `block:${randomUUID()}`;
  const session = `session:${randomUUID()}`;
  const blocks = new Set();
  const env = { REX_BLOCK: parent };
  const run = async (args, { signal } = {}) => {
    const [cmd, verb] = args;
    if (cmd === "whoami")
      return JSON.stringify({
        block_id: parent,
        session_id: session,
        endpoint: "unix:/fake",
        rex_version: "test",
      });
    assert.equal(args[args.indexOf("-s") + 1], session);
    if (cmd === "block" && verb === "inspect")
      return JSON.stringify({
        block: { block_id: parent },
        session_id: session,
      });
    if (cmd === "run") {
      const id = `block:${randomUUID()}`;
      await readFile(args[args.indexOf("--") + 3]);
      blocks.add(id);
      return JSON.stringify({ block_ids: [id] });
    }
    const id = args.includes("-b")
      ? args[args.indexOf("-b") + 1]
      : args[args.indexOf("-s") + 2];
    if (!blocks.has(id))
      throw Object.assign(new Error("not found"), { code: 3 });
    if (cmd === "wait")
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    if (cmd === "block" && verb === "call") return '{"last_exit":null}';
    if (cmd === "block" && verb === "close") {
      blocks.delete(id);
      return "";
    }
    throw new Error(`unexpected command ${cmd}`);
  };
  return createRexBackend({ env, run });
}

registerExecutionBackendConformance({
  test,
  name: "Rex",
  createBackend: transport,
  createHarness: wrapWithConformanceHarness,
});
