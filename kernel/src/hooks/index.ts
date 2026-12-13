// Hosts start a new process for each hook. Avoid initializing pack loaders and other CLI dependencies.
export { handleHook } from "./handle.ts";
export { payloadFailsafe } from "./failsafe.ts";
export { PayloadError } from "../util/errors.ts";
export type { HookDecision } from "../types.ts";
