import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import test from "node:test";
import { promisify } from "node:util";
import {
  createEnvironmentPipe,
  environmentBootstrapPath,
  serializeEnvironment,
} from "pi-cohort-mux";

const exec = promisify(execFile);
const rex = async (...args) =>
  (await exec("rex", ["--autostart=false", ...args], { timeout: 8000 })).stdout;
const json = async (...args) => JSON.parse(await rex(...args, "--json"));
const child = `
  const {createHash} = require("node:crypto");
  const digest = createHash("sha256").update(process.env.MUX_CANARY).digest("hex");
  console.log([process.env.REX_BLOCK, process.cwd(), digest].join("|"));
`;

test("Rex launches FIFO-backed children without displacing the caller", {
  skip:
    process.env.PI_COHORT_MUX_REX_SPIKE === "1"
      ? false
      : "set PI_COHORT_MUX_REX_SPIKE=1 with a running local Rex server",
}, async (t) => {
  // rex new does not select this session in any client. Never use a default
  // target for a mutation: all targets below come from this creation.
  const setup = JSON.parse(
    await rex("new", "mux-spike", "--shell=none", "--json", "--", "/bin/cat"),
  );
  const session = setup.session_id;
  assert.match(session, /^session:[\da-f-]+$/);
  t.after(() => rex("kill", session));
  const {
    window_id: parentWindow,
    block_ids: [parent],
  } = setup.initial_windows[0];
  const layout = () => json("session", "inspect", session);
  const before = await layout();

  for (const placement of ["tab", "split"]) {
    await t.test(placement, async (t) => {
      const value = randomUUID();
      const digest = createHash("sha256").update(value).digest("hex");
      const pipe = await createEnvironmentPipe(
        serializeEnvironment({ MUX_CANARY: value }),
      );
      t.after(() => pipe.cleanup());
      const cwd = await realpath(pipe.directory);
      const created = JSON.parse(
        await rex(
          "run",
          "-s",
          session,
          ...(placement === "split" ? ["-b", parent, "--split=right"] : []),
          "--shell=none",
          "--focus=false",
          "--keep-open",
          "--wait",
          "--json",
          "-c",
          cwd,
          "--",
          "/bin/sh",
          environmentBootstrapPath,
          pipe.pipePath,
          process.execPath,
          "-e",
          child,
        ),
      );
      const [block] = created.block_ids;
      assert.match(block, /^block:[\da-f-]+$/);
      assert.notEqual(block, parent);
      const state = await layout();
      assert.equal(state.active_window_id, parentWindow);
      assert.equal(
        state.windows.find((w) => w.window_id === parentWindow)
          .focused_block_id,
        parent,
      );
      assert.equal(state.windows.length, placement === "split" ? 1 : 2);
      // Inspect only this child: its output is a digest, never an env dump.
      const output = await rex(
        "capture",
        "-s",
        session,
        "-b",
        block,
        "--trim",
        "--unwrap",
      );
      assert.equal(output.trim(), [block, cwd, digest].join("|"));
      await rex("block", "close", "-s", session, block);
      const after = await layout();
      assert.deepEqual(after.windows, before.windows);
    });
  }
});
