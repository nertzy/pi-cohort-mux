/**
 * Shared behavioral contract suite for every `pi-cohort-mux-*` adapter.
 *
 * `pi-cohort`'s upstream `registerExecutionBackendConformance` verifies the
 * generic SPI shape. This suite enforces `pi-cohort-mux`'s own cross-adapter
 * invariants — especially surface retention after clean exit (0) vs non-zero
 * exit, post-release cleanup (`finish("retained")`), non-destructive release,
 * and sibling isolation on close.
 *
 * Every adapter package under `packages/pi-cohort-mux-*` must be registered
 * in `test/adapter-contract.test.mjs` with an explicit `retentionPolicy`.
 */
import assert from "node:assert/strict";

export const RETENTION_POLICIES = new Set(["close-all", "keep-crashed"]);

const REQUIRED_METHODS = ["detect", "launch", "reattach", "close"];

async function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.equal(
    await predicate(),
    true,
    "condition did not hold before timeout",
  );
}

function makeLaunchRequest(label, extra = {}) {
  return {
    runId: `contract-${label}`,
    childId: `child-${label}`,
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)"],
    environment: { CONTRACT_LABEL: label },
    signal: new AbortController().signal,
    awareness: { title: `contract-${label}` },
    ...extra,
  };
}

/**
 * Register the shared `pi-cohort-mux` behavioral contract for one adapter.
 *
 * @param {object} spec
 * @param {typeof import("node:test").test} spec.test
 * @param {string} spec.packageName - Directory name under `packages/`
 * @param {string} spec.name - Human label for test output
 * @param {"close-all" | "keep-crashed"} spec.retentionPolicy
 * @param {(t: import("node:test").TestContext) => Promise<{
 *   backend: object,
 *   isSurfacePresent: (handle: object) => boolean | Promise<boolean>,
 *   triggerExit: (handle: object, opts: { exitCode: number }) => void | Promise<void>,
 *   requestFor?: (label: string) => object,
 * }>} spec.setup
 */
export function registerMuxAdapterContract({
  test,
  packageName,
  name,
  retentionPolicy,
  setup,
}) {
  if (!RETENTION_POLICIES.has(retentionPolicy)) {
    throw new Error(
      `Adapter ${packageName} must declare retentionPolicy in ${[...RETENTION_POLICIES].join(", ")}; got ${String(retentionPolicy)}`,
    );
  }

  const label = `${name} (${packageName})`;
  const request = (harness, tag) =>
    harness.requestFor ? harness.requestFor(tag) : makeLaunchRequest(tag);

  test(`${label} — contract: protocol shape`, async (t) => {
    const { backend } = await setup(t);
    assert.equal(typeof backend.name, "string");
    assert.ok(backend.name.trim().length > 0);
    assert.equal(backend.protocolVersion, 1);
    for (const method of REQUIRED_METHODS) {
      assert.equal(typeof backend[method], "function", `missing ${method}()`);
    }
  });

  test(`${label} — contract: release() is non-blocking and preserves a live surface`, async (t) => {
    const h = await setup(t);
    const lease = await h.backend.launch(request(h, "live-release"));
    try {
      const started = Date.now();
      await lease.release();
      assert.ok(
        Date.now() - started < 1_000,
        "release() must return promptly without waiting for child exit",
      );
      assert.equal(await h.isSurfacePresent(lease.handle), true);
      const reattached = await h.backend.reattach(lease.handle);
      assert.equal(reattached.status, "present");
      await reattached.lease.release();
    } finally {
      await h.backend.close(lease.handle, "contract cleanup");
    }
  });

  test(`${label} — contract: clean exit (0) during active lease removes the surface`, async (t) => {
    const h = await setup(t);
    const lease = await h.backend.launch(request(h, "exit0-active"));
    try {
      await h.triggerExit(lease.handle, { exitCode: 0 });
      await waitFor(async () => !(await h.isSurfacePresent(lease.handle)));
      assert.deepEqual(await h.backend.reattach(lease.handle), {
        status: "gone",
      });
    } finally {
      await lease.release();
    }
  });

  test(`${label} — contract: clean exit (0) after lease.release() removes the surface`, async (t) => {
    const h = await setup(t);
    const lease = await h.backend.launch(request(h, "exit0-released"));
    await lease.release();
    await h.triggerExit(lease.handle, { exitCode: 0 });
    await waitFor(async () => !(await h.isSurfacePresent(lease.handle)));
    assert.deepEqual(await h.backend.reattach(lease.handle), {
      status: "gone",
    });
  });

  test(`${label} — contract: non-zero exit (3) during active lease obeys retentionPolicy (${retentionPolicy})`, async (t) => {
    const h = await setup(t);
    const lease = await h.backend.launch(request(h, "exit3-active"));
    try {
      await h.triggerExit(lease.handle, { exitCode: 3 });
      if (retentionPolicy === "close-all") {
        await waitFor(async () => !(await h.isSurfacePresent(lease.handle)));
        assert.deepEqual(await h.backend.reattach(lease.handle), {
          status: "gone",
        });
      } else {
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(await h.isSurfacePresent(lease.handle), true);
        const reattached = await h.backend.reattach(lease.handle);
        assert.equal(reattached.status, "present");
        await reattached.lease.release();
        await h.backend.close(lease.handle, "contract cleanup");
        await waitFor(async () => !(await h.isSurfacePresent(lease.handle)));
      }
    } finally {
      await lease.release();
    }
  });

  test(`${label} — contract: non-zero exit (3) after lease.release() obeys retentionPolicy (${retentionPolicy})`, async (t) => {
    const h = await setup(t);
    const lease = await h.backend.launch(request(h, "exit3-released"));
    await lease.release();
    await h.triggerExit(lease.handle, { exitCode: 3 });
    if (retentionPolicy === "close-all") {
      await waitFor(async () => !(await h.isSurfacePresent(lease.handle)));
      assert.deepEqual(await h.backend.reattach(lease.handle), {
        status: "gone",
      });
    } else {
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(await h.isSurfacePresent(lease.handle), true);
      await h.backend.close(lease.handle, "contract cleanup");
      await waitFor(async () => !(await h.isSurfacePresent(lease.handle)));
      assert.deepEqual(await h.backend.reattach(lease.handle), {
        status: "gone",
      });
    }
  });

  test(`${label} — contract: close() is idempotent, ignores malformed handles, and isolates siblings`, async (t) => {
    const h = await setup(t);
    const first = await h.backend.launch(request(h, "sibling-a"));
    const second = await h.backend.launch(request(h, "sibling-b"));
    try {
      await h.backend.close({ backend: h.backend.name, data: {} }, "malformed");
      assert.equal(await h.isSurfacePresent(first.handle), true);
      assert.equal(await h.isSurfacePresent(second.handle), true);

      await h.backend.close(first.handle, "first done");
      await waitFor(async () => !(await h.isSurfacePresent(first.handle)));
      assert.equal(
        await h.isSurfacePresent(second.handle),
        true,
        "closing one child must not remove its sibling",
      );

      // Idempotent second close on already-removed surface.
      await h.backend.close(first.handle, "already gone");
      assert.deepEqual(await h.backend.reattach(first.handle), {
        status: "gone",
      });
    } finally {
      await first.release();
      await h.backend.close(second.handle, "cleanup sibling");
      await second.release();
    }
  });
}
