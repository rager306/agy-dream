import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleStop } from "../scripts/dream-hook.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("hooks.json Stop timeout is >= 10s and handleStop skips early when fullyIdle is false", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
  assert.ok(hooks["agy-dream-lifecycle"].SessionStart[0].timeout >= 10);
  assert.ok(hooks["agy-dream-lifecycle"].Stop[0].timeout >= 10);

  const res = handleStop({ fullyIdle: false, workspacePaths: [REPO_ROOT] });
  assert.equal(res.action, "skip");
  assert.equal(res.reason, "not_idle");
  assert.deepEqual(res.output, {});
});
