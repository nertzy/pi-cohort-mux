import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { createJiti } from "jiti";

const exec = promisify(execFile);

const jiti = createJiti(import.meta.url);
const { installMuxAdapter } = await jiti.import("pi-cohort-mux/adapter");
const { selectExecutionBackend, EXECUTION_BACKEND_PROTOCOL_VERSION } =
  await jiti.import("pi-cohort/execution-backend");
const { default: installFakeAdapter } = await jiti.import(
  "./fixtures/fake-adapter/src/index.js",
);

const fixture = (path) => new URL(`fixtures/${path}`, import.meta.url);
const hub = () => globalThis[Symbol.for("pi-cohort.execution-backends.v1")];

const ACCENT = (text) => `<${text}>`;
const theme = { fg: (_token, text) => ACCENT(text), bold: (text) => text };

function fakeBackend(name) {
  return {
    name,
    protocolVersion: 1,
    detect: async () => ({ available: true }),
    launch: async () => {
      throw new Error("not launched in this test");
    },
    reattach: async () => ({ status: "gone" }),
    close: async () => {},
  };
}

function fakePi() {
  const resolvers = [];
  return { resolvers, registerToolRenderer: (r) => resolvers.push(r) };
}

function badgeFrom(resolver, backend) {
  const base = {
    renderCall: () => ({ render: () => ["subagent delegate"] }),
    renderResult: () => ({ render: () => [] }),
  };
  const renderers = resolver("subagent", () => base);
  const context = { state: {} };
  const call = renderers.renderCall({}, theme, context);
  renderers.renderResult(
    {
      content: [],
      details: { results: [{ executionSurface: { handle: { backend } } }] },
    },
    {},
    theme,
    context,
  );
  return call.render(80)[0].trimEnd();
}

test("installs an adapter from its own module URL and badges calls with the backend's name", async () => {
  const pi = fakePi();
  const dispose = installFakeAdapter(pi);
  try {
    const { selection } = await selectExecutionBackend("fakemux");
    assert.equal(selection.backend.name, "fakemux");
    assert.equal(pi.resolvers.length, 1);
    assert.equal(
      badgeFrom(pi.resolvers[0], "fakemux"),
      `subagent delegate ${ACCENT("[fakemux]")}`,
    );
    assert.equal(badgeFrom(pi.resolvers[0], "native"), "subagent delegate");
  } finally {
    dispose();
  }
  await assert.rejects(
    selectExecutionBackend("fakemux"),
    /Execution backend 'fakemux' is not registered/,
  );
});

test("derives pi-cohort's reload descriptor from the adapter's package by convention", () => {
  const dispose = installFakeAdapter(fakePi());
  try {
    assert.deepEqual(hub().reloadDescriptors.get("fakemux"), {
      protocolVersion: EXECUTION_BACKEND_PROTOCOL_VERSION,
      packageJsonUrl: fixture("fake-adapter/package.json").href,
      publicSubpath: "./execution-backend",
      factoryExport: "default",
    });
  } finally {
    dispose();
  }
});

test("registers the backend when the host has no tool renderers", async () => {
  const dispose = installFakeAdapter(undefined);
  try {
    const { selection } = await selectExecutionBackend("fakemux");
    assert.equal(selection.backend.name, "fakemux");
  } finally {
    dispose();
  }
});

test("rejects a package without an ./execution-backend export and adds no badge", () => {
  const pi = fakePi();
  assert.throws(
    () =>
      installMuxAdapter(
        pi,
        fixture("no-backend-export/src/index.js").href,
        () => fakeBackend("noexport"),
      ),
    /export_not_public/,
  );
  assert.equal(pi.resolvers.length, 0, "no badge for a rejected backend");
  assert.equal(hub().backends.has("noexport"), false);
});

test("rejects a module URL with no package.json above it", () => {
  assert.throws(
    () =>
      installMuxAdapter(fakePi(), "file:///nonexistent/src/index.js", () =>
        fakeBackend("orphan"),
      ),
    /no package\.json above file:\/\/\/nonexistent\/src\/index\.js/,
  );
});

test("rejects duplicate backend registration and incompatible hub versions without adding a badge", () => {
  const first = installFakeAdapter(fakePi());
  try {
    const secondPi = fakePi();
    assert.throws(
      () => installFakeAdapter(secondPi),
      /Execution backend 'fakemux' is already registered/,
    );
    assert.equal(secondPi.resolvers.length, 0);
  } finally {
    first();
  }

  const hubSymbol = Symbol.for("pi-cohort.execution-backends.v1");
  const savedHub = globalThis[hubSymbol];
  globalThis[hubSymbol] = { protocolVersion: 999, backends: new Map() };
  try {
    const pi = fakePi();
    assert.throws(
      () => installFakeAdapter(pi),
      /Incompatible execution backend registration hub/,
    );
    assert.equal(pi.resolvers.length, 0);
  } finally {
    if (savedHub === undefined) delete globalThis[hubSymbol];
    else globalThis[hubSymbol] = savedHub;
  }
});

test("activates without pi-cohort in node_modules (e.g. git: or local-path pi-cohort installs)", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-cohort-mux-no-peer-"));
  try {
    await cp(new URL("../src", import.meta.url), join(scratch, "src"), {
      recursive: true,
    });
    await mkdir(join(scratch, "node_modules/@earendil-works"), {
      recursive: true,
    });
    await symlink(
      new URL("../../../node_modules/@earendil-works/pi-tui", import.meta.url),
      join(scratch, "node_modules/@earendil-works/pi-tui"),
      "dir",
    );
    await writeFile(
      join(scratch, "package.json"),
      JSON.stringify({ name: "isolated-mux-check", type: "module" }),
    );
    await cp(fixture("fake-adapter"), join(scratch, "fake-adapter"), {
      recursive: true,
    });

    const adapterUrl = pathToFileURL(join(scratch, "src/adapter.js")).href;
    const entryUrl = pathToFileURL(
      join(scratch, "fake-adapter/src/index.js"),
    ).href;
    const script = `
      import assert from "node:assert/strict";
      import { realpathSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      import { installMuxAdapter } from ${JSON.stringify(adapterUrl)};

      const backend = {
        name: "isolatedmux",
        protocolVersion: 1,
        detect: async () => ({ available: true }),
        launch: async () => { throw new Error("unused"); },
        reattach: async () => ({ status: "gone" }),
        close: async () => {},
      };
      const resolvers = [];
      const dispose = installMuxAdapter(
        { registerToolRenderer: (r) => resolvers.push(r) },
        ${JSON.stringify(entryUrl)},
        () => backend,
      );
      const hub = globalThis[Symbol.for("pi-cohort.execution-backends.v1")];
      assert.equal(hub.protocolVersion, 1);
      assert.equal(hub.backends.get("isolatedmux"), backend);
      const reload = hub.reloadDescriptors.get("isolatedmux");
      assert.equal(
        reload.packageJsonUrl,
        pathToFileURL(realpathSync(${JSON.stringify(join(scratch, "fake-adapter/package.json"))})).href,
      );
      assert.equal(reload.publicSubpath, "./execution-backend");
      assert.equal(reload.factoryExport, "default");
      assert.equal(Object.isFrozen(reload), true);
      assert.equal(resolvers.length, 1);
      dispose();
      assert.equal(hub.backends.has("isolatedmux"), false);
      assert.equal(hub.reloadDescriptors.has("isolatedmux"), false);
    `;
    await exec(process.execPath, ["--input-type=module", "-e", script], {
      cwd: scratch,
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
