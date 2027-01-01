import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSubagentBadgeResolver } from "./tool-badge.js";

// The adapter convention: an adapter package exports "./execution-backend",
// whose default export is a zero-argument backend factory. This module is the
// only place that knows how that maps onto pi-cohort's registration.
const BACKEND_SUBPATH = "./execution-backend";
const BACKEND_FACTORY_EXPORT = "default";

// Pi loads managed npm:, git:, and local-path packages from separate module
// roots with peer installation suppressed, so pi-cohort may not live in
// node_modules beside this package. Register directly on pi-cohort's versioned
// global hub so adapters work regardless of how pi-cohort was installed or in
// what order extensions load.
const EXECUTION_BACKEND_PROTOCOL_VERSION = 1;
const EXECUTION_BACKEND_HUB_SYMBOL = Symbol.for(
  "pi-cohort.execution-backends.v1",
);
const REQUIRED_METHODS = ["detect", "launch", "reattach", "close"];

// An adapter's whole Pi extension. `moduleUrl` is the calling module's
// import.meta.url, which locates the adapter's package; `createBackend` is the
// same factory the package default-exports from "./execution-backend". The
// badge is added only after registration accepts the backend.
export function installMuxAdapter(pi, moduleUrl, createBackend) {
  const packagePath = packageJsonAbove(moduleUrl);
  const backend = createBackend();
  const dispose = registerOnGlobalHub(backend, packagePath);
  pi?.registerToolRenderer?.(createSubagentBadgeResolver(backend.name));
  return dispose;
}

function registerOnGlobalHub(backend, packagePath) {
  assertBackend(backend);
  const reload = validatedReloadDescriptor(packagePath, backend.name);
  const registrationHub = executionBackendHub();
  if (registrationHub.backends.has(backend.name)) {
    throw new Error(
      `Execution backend '${backend.name}' is already registered`,
    );
  }
  registrationHub.backends.set(backend.name, backend);
  registrationHub.reloadDescriptors ??= new Map();
  registrationHub.reloadDescriptors.set(backend.name, reload);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (registrationHub.backends.get(backend.name) === backend) {
      registrationHub.backends.delete(backend.name);
      registrationHub.reloadDescriptors?.delete(backend.name);
    }
  };
}

function executionBackendHub() {
  const existing = globalThis[EXECUTION_BACKEND_HUB_SYMBOL];
  if (existing === undefined) {
    const created = {
      protocolVersion: EXECUTION_BACKEND_PROTOCOL_VERSION,
      backends: new Map(),
      reloadDescriptors: new Map(),
    };
    globalThis[EXECUTION_BACKEND_HUB_SYMBOL] = created;
    return created;
  }
  if (!isCompatibleHub(existing)) {
    throw new Error("Incompatible execution backend registration hub");
  }
  return existing;
}

function isCompatibleHub(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    value.protocolVersion === EXECUTION_BACKEND_PROTOCOL_VERSION &&
    value.backends instanceof Map &&
    (value.reloadDescriptors === undefined ||
      value.reloadDescriptors instanceof Map)
  );
}

function assertBackend(backend) {
  if (!backend || typeof backend !== "object") {
    throw new Error("Execution backend must be an object");
  }
  if (typeof backend.name !== "string" || backend.name.trim() === "") {
    throw new Error("Execution backend name must be nonblank");
  }
  if (backend.protocolVersion !== EXECUTION_BACKEND_PROTOCOL_VERSION) {
    throw new Error("Execution backend protocol version is incompatible");
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof backend[method] !== "function") {
      throw new Error(`Execution backend ${method} must be a function`);
    }
  }
  const prefixes = backend.surfaceEnvironmentPrefixes;
  if (
    prefixes !== undefined &&
    (!Array.isArray(prefixes) ||
      prefixes.some(
        (prefix) => typeof prefix !== "string" || prefix.trim() === "",
      ))
  ) {
    throw new Error(
      "Execution backend surfaceEnvironmentPrefixes must be nonblank strings",
    );
  }
}

function validatedReloadDescriptor(packagePath, backendName) {
  const canonical = realpathSync(packagePath);
  const metadata = JSON.parse(readFileSync(canonical, "utf8"));
  if (!hasExplicitPublicExport(metadata?.exports, BACKEND_SUBPATH)) {
    throw new Error(
      `Execution backend reload failed: export_not_public (${backendName})`,
    );
  }
  return Object.freeze({
    protocolVersion: EXECUTION_BACKEND_PROTOCOL_VERSION,
    packageJsonUrl: pathToFileURL(canonical).href,
    publicSubpath: BACKEND_SUBPATH,
    factoryExport: BACKEND_FACTORY_EXPORT,
  });
}

function hasExplicitPublicExport(packageExports, subpath) {
  return (
    isRecord(packageExports) &&
    Object.hasOwn(packageExports, subpath) &&
    hasExportTarget(packageExports[subpath])
  );
}

function hasExportTarget(value) {
  if (typeof value === "string") return value.startsWith("./");
  if (Array.isArray(value)) return value.some(hasExportTarget);
  return isRecord(value) && Object.values(value).some(hasExportTarget);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function packageJsonAbove(moduleUrl) {
  for (
    let directory = dirname(fileURLToPath(moduleUrl));
    ;
    directory = dirname(directory)
  ) {
    const candidate = join(directory, "package.json");
    if (existsSync(candidate)) return candidate;
    if (dirname(directory) === directory) {
      throw new Error(`no package.json above ${moduleUrl}`);
    }
  }
}
