import { serializeEnvironment } from "pi-cohort-mux";
import { createRexExecutionBackend } from "./rex-backend.js";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const USAGE = `Usage: pi-cohort-mux-rex-run [options] -- <command> [args...]

Run a command visibly inside a Rex tab or split using pi-cohort-mux-rex's
secret-free 0700 FIFO environment pipe and lifecycle teardown.

Options:
  --label <text>            Rex block label (default: pi)
  --cwd <dir>               Working directory for the child (default: current cwd)
  --placement <tab|split>   Rex placement (default: PI_COHORT_MUX_REX_PLACEMENT or tab)
  --keep-open               Keep the Rex block open even on exit 0
  --timeout <seconds>       Kill and close the Rex block after N seconds (exit 124)
  --pass-env <KEY>          Pipe only named environment keys from caller env (repeatable)
  --unset-env <KEY>         Exclude named environment key from piped env (repeatable)
  --json                    Emit a single structured JSON result line on stdout
  -h, --help                Show this help and exit 0
`;

export class RunnerUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "RunnerUsageError";
  }
}

function readValue(argv, index, inlineValue, flag) {
  if (inlineValue !== undefined)
    return { value: inlineValue, nextIndex: index };
  if (index + 1 >= argv.length) {
    throw new RunnerUsageError(`missing value for ${flag}`);
  }
  return { value: argv[index + 1], nextIndex: index + 1 };
}

function assertEnvKey(key, flag) {
  if (!ENV_NAME_RE.test(key)) {
    throw new RunnerUsageError(
      `invalid environment variable name for ${flag}: ${key}`,
    );
  }
}

export function parseRunnerArgs(
  argv,
  { cwd = process.cwd(), env = process.env } = {},
) {
  let label = "pi";
  let effectiveCwd = cwd;
  let placement = env.PI_COHORT_MUX_REX_PLACEMENT || "tab";
  let keepOpen = false;
  let timeoutMs = null;
  const passEnv = [];
  const unsetEnv = [];
  let json = false;
  let help = false;
  let commandIndex = -1;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      commandIndex = i + 1;
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      commandIndex = i;
      break;
    }

    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : token.slice(eq + 1);

    if (flag === "-h" || flag === "--help") {
      help = true;
      continue;
    }
    if (flag === "--keep-open") {
      if (inlineValue !== undefined) {
        throw new RunnerUsageError("--keep-open does not take a value");
      }
      keepOpen = true;
      continue;
    }
    if (flag === "--json") {
      if (inlineValue !== undefined) {
        throw new RunnerUsageError("--json does not take a value");
      }
      json = true;
      continue;
    }
    if (flag === "--label") {
      const res = readValue(argv, i, inlineValue, flag);
      label = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--cwd") {
      const res = readValue(argv, i, inlineValue, flag);
      effectiveCwd = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--placement") {
      const res = readValue(argv, i, inlineValue, flag);
      placement = res.value;
      i = res.nextIndex;
      continue;
    }
    if (flag === "--timeout") {
      const res = readValue(argv, i, inlineValue, flag);
      const seconds = Number(res.value);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new RunnerUsageError(
          `--timeout must be a positive finite number of seconds (got ${res.value})`,
        );
      }
      timeoutMs = Math.round(seconds * 1000);
      i = res.nextIndex;
      continue;
    }
    if (flag === "--pass-env") {
      const res = readValue(argv, i, inlineValue, flag);
      assertEnvKey(res.value, flag);
      passEnv.push(res.value);
      i = res.nextIndex;
      continue;
    }
    if (flag === "--unset-env") {
      const res = readValue(argv, i, inlineValue, flag);
      assertEnvKey(res.value, flag);
      unsetEnv.push(res.value);
      i = res.nextIndex;
      continue;
    }
    throw new RunnerUsageError(`unknown option: ${flag}`);
  }

  if (help) {
    return {
      help: true,
      label,
      cwd: effectiveCwd,
      placement,
      keepOpen,
      timeoutMs,
      passEnv,
      unsetEnv,
      json,
      command: null,
      args: [],
    };
  }

  if (!["tab", "split"].includes(placement)) {
    throw new RunnerUsageError(
      `unsupported --placement "${placement}" (expected tab or split)`,
    );
  }
  if (commandIndex === -1 || commandIndex >= argv.length) {
    throw new RunnerUsageError("missing command to run");
  }

  return {
    help: false,
    label,
    cwd: effectiveCwd,
    placement,
    keepOpen,
    timeoutMs,
    passEnv,
    unsetEnv,
    json,
    command: argv[commandIndex],
    args: argv.slice(commandIndex + 1),
  };
}

export function selectRunnerEnvironment(
  env = {},
  { passEnv = [], unsetEnv = [] } = {},
) {
  const excluded = new Set(unsetEnv);
  const selected = {};

  if (passEnv.length > 0) {
    for (const key of passEnv) {
      if (key.startsWith("REX_") || excluded.has(key)) continue;
      if (!Object.hasOwn(env, key) || env[key] === undefined) continue;
      const value = env[key];
      serializeEnvironment({ [key]: value });
      selected[key] = value;
    }
    return selected;
  }

  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("REX_") || excluded.has(key) || value === undefined) {
      continue;
    }
    try {
      serializeEnvironment({ [key]: value });
      selected[key] = value;
    } catch {
      // Skip inherited shell vars with newlines, padding, or wrapped quotes
      // (such as FZF_*_OPTS or LESS) that the FIFO serializer rejects.
    }
  }
  return selected;
}

export async function runInRex(
  {
    command,
    args = [],
    cwd = process.cwd(),
    label = "pi",
    placement = "tab",
    keepOpen = false,
    timeoutMs = null,
    env = process.env,
    passEnv = [],
    unsetEnv = [],
    signal,
  },
  { createBackend = createRexExecutionBackend, run } = {},
) {
  const environment = selectRunnerEnvironment(env, { passEnv, unsetEnv });
  const backend = createBackend({
    env,
    placement,
    keepOpen,
    releaseWaitMs: 0,
    ...(run ? { run } : {}),
  });

  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  let timer = null;

  const onExternalAbort = () => {
    aborted = true;
    controller.abort(signal.reason ?? new Error("aborted"));
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (timeoutMs !== null && timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
  }

  let lease = null;
  let blockId = null;
  let sessionId = null;
  let childExitStatus;
  let surfaceClosed = false;
  let disconnectedReason = null;
  let closingPromise = null;

  const forceClose = () => {
    if (!lease || surfaceClosed) return Promise.resolve();
    if (!closingPromise) {
      closingPromise = backend
        .close(lease.handle)
        .then(() => {
          surfaceClosed = true;
        })
        .catch(() => {})
        .finally(() => lease.release().catch(() => {}));
    }
    return closingPromise;
  };

  try {
    lease = await backend.launch({
      command,
      args,
      cwd,
      environment,
      awareness: { title: label },
      signal: controller.signal,
    });
    blockId = lease.handle?.surface?.id ?? null;
    sessionId = lease.handle?.data?.sessionId ?? null;

    if (controller.signal.aborted) {
      await forceClose();
    } else {
      controller.signal.addEventListener("abort", forceClose, { once: true });
      for await (const event of lease.events) {
        if (event.type === "exited") {
          childExitStatus = event.status;
          if (childExitStatus === 0 && !keepOpen) {
            // Wait for observe() to auto-close the Rex block before returning.
            continue;
          }
          break;
        }
        if (event.type === "surface_closed") {
          surfaceClosed = true;
          break;
        }
        if (event.type === "backend_disconnected") {
          disconnectedReason = event.reason || "Rex observation failed";
          break;
        }
      }
    }
  } catch (error) {
    if (!timedOut && !aborted) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        aborted: false,
        signal: null,
        blockId,
        sessionId,
        placement,
        keptOpen: false,
        error: error?.message || String(error),
      };
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    controller.signal.removeEventListener("abort", forceClose);
    if (timedOut || aborted) {
      await forceClose();
    }
    if (lease) {
      await lease.release().catch(() => {});
    }
  }

  if (timedOut) {
    return {
      ok: false,
      exitCode: 124,
      timedOut: true,
      aborted: false,
      signal: null,
      blockId,
      sessionId,
      placement,
      keptOpen: false,
      error: `timed out after ${timeoutMs / 1000}s`,
    };
  }

  if (aborted) {
    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      aborted: true,
      signal: null,
      blockId,
      sessionId,
      placement,
      keptOpen: false,
      error: "aborted",
    };
  }

  if (childExitStatus === 0) {
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      aborted: false,
      signal: null,
      blockId,
      sessionId,
      placement,
      keptOpen: keepOpen || !surfaceClosed,
      error: null,
    };
  }

  if (Number.isInteger(childExitStatus)) {
    return {
      ok: false,
      exitCode: childExitStatus,
      timedOut: false,
      aborted: false,
      signal: null,
      blockId,
      sessionId,
      placement,
      keptOpen: !surfaceClosed,
      error: `child exited with status ${childExitStatus}`,
    };
  }

  if (childExitStatus === null) {
    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      aborted: false,
      signal: null,
      blockId,
      sessionId,
      placement,
      keptOpen: !surfaceClosed,
      error: "child exited by signal",
    };
  }

  if (surfaceClosed) {
    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      aborted: false,
      signal: null,
      blockId,
      sessionId,
      placement,
      keptOpen: false,
      error: "Rex block closed before reporting an exit status",
    };
  }

  return {
    ok: false,
    exitCode: 1,
    timedOut: false,
    aborted: false,
    signal: null,
    blockId,
    sessionId,
    placement,
    keptOpen: !surfaceClosed,
    error: disconnectedReason || "Rex observation ended without an exit status",
  };
}

export async function runCli(
  argv,
  {
    env = process.env,
    cwd = process.cwd(),
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
    signalTarget = process,
    createBackend,
    run,
  } = {},
) {
  let parsed;
  try {
    parsed = parseRunnerArgs(argv, { cwd, env });
  } catch (error) {
    if (error instanceof RunnerUsageError) {
      stderr(`pi-cohort-mux-rex-run: ${error.message}\n${USAGE}`);
      return 2;
    }
    throw error;
  }

  if (parsed.help) {
    stdout(USAGE);
    return 0;
  }

  const controller = new AbortController();
  let receivedSignal = null;
  const handlers = new Map();

  for (const sig of ["SIGTERM", "SIGINT"]) {
    const handler = () => {
      if (receivedSignal) return;
      receivedSignal = sig;
      controller.abort(new Error(`terminated by ${sig}`));
    };
    handlers.set(sig, handler);
    signalTarget.on(sig, handler);
  }

  let result;
  try {
    result = await runInRex(
      {
        command: parsed.command,
        args: parsed.args,
        cwd: parsed.cwd,
        label: parsed.label,
        placement: parsed.placement,
        keepOpen: parsed.keepOpen,
        timeoutMs: parsed.timeoutMs,
        env,
        passEnv: parsed.passEnv,
        unsetEnv: parsed.unsetEnv,
        signal: controller.signal,
      },
      { ...(createBackend ? { createBackend } : {}), ...(run ? { run } : {}) },
    );
  } finally {
    for (const [sig, handler] of handlers) {
      signalTarget.off(sig, handler);
    }
  }

  if (receivedSignal) {
    result = {
      ...result,
      ok: false,
      exitCode: receivedSignal === "SIGTERM" ? 143 : 130,
      signal: receivedSignal,
      error: `terminated by ${receivedSignal}`,
    };
  }

  if (parsed.json) {
    stdout(`${JSON.stringify(result)}\n`);
  } else if (!result.ok && result.error) {
    stderr(`pi-cohort-mux-rex-run: ${result.error}\n`);
  }

  return result.exitCode;
}
