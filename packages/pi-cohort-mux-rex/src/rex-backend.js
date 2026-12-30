import { execFile } from "node:child_process";
import { mkdir, readlink, rename } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createEnvironmentPipe,
  createEventQueue,
  createLease,
  environmentBootstrapPath,
  serializeEnvironment,
} from "pi-cohort-mux";

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL("./launch.sh", import.meta.url));
const idPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const blockId = new RegExp(`^block:${idPattern}$`);
const sessionId = new RegExp(`^session:${idPattern}$`);
const absent = (error) => error?.code === 3;

// Rex accepts labels, prefixes and default targets. Never let a persisted
// handle or a malformed creation result invoke those conveniences.
function valid(handle) {
  return (
    handle?.protocolVersion === 1 &&
    handle.backend === "rex" &&
    handle.surface?.kind === "block" &&
    typeof handle.surface.id === "string" &&
    blockId.test(handle.surface.id) &&
    typeof handle.data?.sessionId === "string" &&
    sessionId.test(handle.data.sessionId)
  );
}

export function createRexExecutionBackend({
  env = process.env,
  placement = env.PI_COHORT_MUX_REX_PLACEMENT || "tab",
  releaseWaitMs = 10000,
  keepOpen = false,
  run = async (args, options = {}) =>
    (
      await exec("rex", ["--autostart=false", ...args], {
        env,
        timeout: 10000,
        ...options,
      })
    ).stdout,
} = {}) {
  const parent = env.REX_BLOCK;
  const configError = !blockId.test(parent)
    ? "REX_BLOCK must identify a full Rex block"
    : !["tab", "split"].includes(placement)
      ? "unsupported Rex placement (expected tab or split)"
      : null;
  const json = async (...args) => JSON.parse(await run(args));
  const target = (handle) => ["-s", handle.data.sessionId, handle.surface.id];

  async function location() {
    if (configError) throw new Error(configError);
    const who = await json("whoami", "--json");
    if (
      who.block_id !== parent ||
      !sessionId.test(who.session_id) ||
      !who.endpoint?.startsWith("unix:")
    ) {
      throw new Error("Rex requires a live block on a local Unix socket");
    }
    const here = await json(
      "block",
      "inspect",
      "-s",
      who.session_id,
      parent,
      "--json",
    );
    if (here.block?.block_id !== parent || here.session_id !== who.session_id)
      throw new Error("Rex did not resolve the caller's exact block");
    return who;
  }

  const subscribers = new Map();
  const pendingRelease = new Map();
  async function close(handle) {
    if (!valid(handle) || handle.surface.id === parent) return;
    const id = handle.surface.id;
    pendingRelease.get(id)?.();
    const observers = subscribers.get(id);
    for (const observer of observers ?? []) observer.requested = true;
    try {
      await run(["block", "close", ...target(handle)]);
    } catch (error) {
      if (!absent(error)) {
        for (const observer of observers ?? []) observer.requested = false;
        throw error;
      }
    } finally {
      pendingRelease.get(id)?.();
    }
  }

  async function state(handle, signal) {
    try {
      const result = JSON.parse(
        await run(
          [
            "block",
            "call",
            "-s",
            handle.data.sessionId,
            "-b",
            handle.surface.id,
            "process",
          ],
          { signal },
        ),
      );
      return { present: true, exit: result.last_exit };
    } catch (error) {
      if (absent(error)) return { present: false };
      throw error;
    }
  }

  function observe(handle, request, initial = []) {
    const id = handle.surface.id;
    pendingRelease.get(id)?.();
    const queue = createEventQueue(initial);
    const stop = new AbortController();
    const { signal } = stop;
    const fact = (body) => ({
      source: "mux",
      surface: handle.surface,
      timestamp: Date.now(),
      ...body,
    });
    const observer = { requested: false };
    const observers = subscribers.get(id) ?? new Set();
    subscribers.set(id, observers);
    observers.add(observer);
    let released = false;
    let pollingRemoval = false;
    let finished = false;
    let releaseTimer;
    let cancelRelease;
    const clearReleaseTimer = () => {
      if (releaseTimer !== undefined) {
        clearTimeout(releaseTimer);
        releaseTimer = undefined;
      }
    };
    const push = (event) => {
      if (!released) queue.push(event);
    };
    const closed = () =>
      fact({ type: "surface_closed", requested: observer.requested });
    const exited = (exit) =>
      fact({
        type: "exited",
        status: Number.isInteger(exit.exit_code) ? exit.exit_code : null,
        signal: null,
      });
    const failed = () =>
      fact({ type: "backend_disconnected", reason: "Rex observation failed" });
    let disconnected = false;
    function disconnect() {
      disconnected = true;
      push(failed());
    }
    const watching = (async () => {
      // A scoped wait returns the stored exit even for an instant child.
      // CLI errors share exit codes with the child: only the JSON payload
      // is evidence of a process exit.
      let stdout;
      try {
        stdout = await run(["wait", ...target(handle), "--json"], {
          signal,
          timeout: 0,
        });
      } catch (error) {
        if (signal.aborted) return;
        stdout = error.stdout;
      }
      let exit;
      if (stdout?.trim()) exit = JSON.parse(stdout);
      if (!Number.isInteger(exit?.exit_code)) {
        const snapshot = await state(handle, signal);
        if (!snapshot.present) {
          push(closed());
          return;
        }
        if (!snapshot.exit) {
          disconnect();
          return;
        }
        exit = snapshot.exit;
      }
      if (signal.aborted) return;
      clearReleaseTimer();
      push(exited(exit));
      if (exit.exit_code === 0 && !keepOpen) {
        await close(handle);
        push(closed());
        return;
      }
      if (released) return;
      // wait returns immediately on an exited terminal. Only after failure
      // check for removal without repeatedly emitting the same exit.
      pollingRemoval = true;
      while (!signal.aborted) {
        if (!(await state(handle, signal)).present) {
          push(closed());
          return;
        }
        await delay(2000, undefined, { signal });
      }
    })()
      .catch(() => {
        if (!signal.aborted) disconnect();
      })
      .finally(() => {
        finished = true;
        clearReleaseTimer();
        if (cancelRelease && pendingRelease.get(id) === cancelRelease) {
          pendingRelease.delete(id);
        }
      });

    return createLease({
      handle,
      request,
      eventQueue: queue,
      async reconcile(lost) {
        const facts = lost ? [lost] : [];
        try {
          const snapshot = await state(handle);
          facts.push(
            !snapshot.present
              ? closed()
              : snapshot.exit
                ? exited(snapshot.exit)
                : fact({
                    type: "unknown",
                    fact: "snapshot",
                    reason: "Rex block present",
                  }),
          );
          if (disconnected && snapshot.present) facts.push(failed());
        } catch {
          facts.push(failed());
        }
        return facts;
      },
      async releaseTransport() {
        released = true;
        observers.delete(observer);
        if (!observers.size) subscribers.delete(id);
        if (
          finished ||
          pollingRemoval ||
          observer.requested ||
          subscribers.has(id) ||
          !(releaseWaitMs > 0)
        ) {
          stop.abort();
          await watching;
          return;
        }
        cancelRelease = () => {
          clearReleaseTimer();
          if (pendingRelease.get(id) === cancelRelease)
            pendingRelease.delete(id);
          stop.abort();
        };
        pendingRelease.get(id)?.();
        pendingRelease.set(id, cancelRelease);
        releaseTimer = setTimeout(cancelRelease, releaseWaitMs);
        releaseTimer.unref?.();
      },
    });
  }

  return {
    name: "rex",
    protocolVersion: 1,
    surfaceEnvironmentPrefixes: ["REX_"],
    async detect() {
      try {
        const who = await location();
        return {
          available: true,
          version: String(who.rex_version ?? ""),
          capabilities: [],
        };
      } catch (error) {
        return {
          available: false,
          version: "",
          capabilities: [],
          reason: configError ?? error.message,
        };
      }
    },
    async launch(request) {
      if (request.secretPipePath !== undefined)
        throw new Error("Rex cannot transport secretPipePath");
      request.signal?.throwIfAborted();
      const who = await location();
      const environment = Object.fromEntries(
        Object.entries(request.environment ?? {}).filter(
          ([key]) => !key.startsWith("REX_"),
        ),
      );
      const pipe = await createEnvironmentPipe(
        serializeEnvironment(environment),
        { always: true },
      );
      // Observe rejection even if creation fails before the handoff.
      pipe.writer.completion.catch(() => {});
      let handle;
      const claim = join(pipe.directory, "claim");
      let claimCreated = false;
      try {
        try {
          await mkdir(claim, { mode: 0o700 });
          claimCreated = true;
          request.signal?.throwIfAborted();
          const made = JSON.parse(
            await run(
              [
                "run",
                "-s",
                who.session_id,
                ...(placement === "split"
                  ? ["-b", parent, "--split=right"]
                  : []),
                "--focus=false",
                "--shell=none",
                "--keep-open",
                "--json",
                "--label",
                String(request.awareness?.title || "pi").slice(0, 64),
                "-c",
                request.cwd,
                "--",
                "/bin/sh",
                launcher,
                pipe.pipePath,
                who.session_id,
                parent,
                environmentBootstrapPath,
                request.command,
                ...request.args,
              ],
              { signal: request.signal },
            ),
          );
          const id = made.block_ids?.[0];
          if (
            !Array.isArray(made.block_ids) ||
            made.block_ids.length !== 1 ||
            typeof id !== "string" ||
            !blockId.test(id) ||
            id === parent
          )
            throw new Error("Rex did not return a new exact block id");
          handle = {
            protocolVersion: 1,
            backend: "rex",
            surface: { kind: "block", id },
            display: {
              label: `rex:${id}`,
              hint: `Rex ${placement} in ${who.session_id}`,
            },
            data: { sessionId: who.session_id },
          };
          const signal = AbortSignal.any([
            AbortSignal.timeout(10000),
            ...(request.signal ? [request.signal] : []),
          ]);
          signal.throwIfAborted();
          let onAbort;
          try {
            await Promise.race([
              pipe.writer.completion,
              new Promise((_, reject) => {
                onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
              }),
            ]);
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        } catch (error) {
          if (!handle && claimCreated) {
            // Detach the whole claim before looking for its owner. A late
            // launcher can no longer publish there, even during pipe cleanup.
            const detached = join(pipe.directory, "cancelled");
            await rename(claim, detached);
            let id;
            try {
              id = await readlink(join(detached, "owner"));
            } catch (claimError) {
              if (claimError.code !== "ENOENT") throw claimError;
            }
            if (blockId.test(id) && id !== parent) {
              try {
                await run(["block", "close", "-s", who.session_id, id]);
              } catch (closeError) {
                if (!absent(closeError))
                  throw new AggregateError(
                    [error, closeError],
                    `Rex rollback failed for ${id}`,
                  );
              }
            }
          }
          throw error;
        } finally {
          await pipe.cleanup();
        }
        request.signal?.throwIfAborted();
        return observe(handle, request);
      } catch (error) {
        if (handle) await close(handle);
        throw error;
      }
    },
    async reattach(handle) {
      if (!valid(handle) || handle.surface.id === parent)
        return { status: "unknown", reason: "invalid Rex handle" };
      pendingRelease.get(handle.surface.id)?.();
      try {
        const snapshot = await state(handle);
        if (!snapshot.present) return { status: "gone" };
        return {
          status: "present",
          lease: observe(handle, {}, [
            {
              type: "unknown",
              fact: "snapshot",
              reason: "Rex block present",
              source: "mux",
              surface: handle.surface,
              timestamp: Date.now(),
            },
          ]),
        };
      } catch {
        return { status: "unknown", reason: "Rex block query failed" };
      }
    },
    close,
  };
}

export { createRexExecutionBackend as createRexBackend };
export default createRexExecutionBackend;
