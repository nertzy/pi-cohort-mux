import { installMuxAdapter } from "pi-cohort-mux/adapter";

import { createRexExecutionBackend } from "./rex-backend.js";

export {
  createRexBackend,
  createRexExecutionBackend,
} from "./rex-backend.js";

export default function installPiCohortMuxRex(pi) {
  return installMuxAdapter(pi, import.meta.url, createRexExecutionBackend);
}
