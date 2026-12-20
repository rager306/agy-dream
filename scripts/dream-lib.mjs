/**
 * Public barrel for `agy-dream` shared zero-dependency primitives.
 *
 * Re-exports all 31 public symbols from focused internal modules:
 * - `./dream-runtime.mjs` — manifest, atomic/JSONL I/O, subagent checks, workspace/CE paths, atomic PID locks
 * - `./dream-policy.mjs`  — declarative policy loader, shared `decision.json`, env-file reader, secret redaction
 */

export * from "./dream-policy.mjs";
export * from "./dream-runtime.mjs";
