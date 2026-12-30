import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyChanges,
  collect2brainWakeupRecall,
  detect2brainRepo,
  handoffTo2brainSleep,
  is2brainManagedWriteTarget,
  runDreamCycle,
} from "../scripts/dream-audit.mjs";
import { collectSessionRecall, handleSessionStart } from "../scripts/dream-hook.mjs";
import { loadPolicy, writeFileAtomic } from "../scripts/dream-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUDIT_BIN = path.join(ROOT, "scripts", "dream-audit.mjs");

function makeTempDir(prefix = "agy-dream-2brain-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function has2brainBinary() {
  const res = spawnSync("2brain", ["--version"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
  return !res.error && res.status === 0;
}

test("detect2brainRepo validates confined .2brain/repo.yaml and rejects symlinks or escaping memory_root", () => {
  const ws = makeTempDir();
  try {
    assert.equal(detect2brainRepo(ws).managed, false);

    fs.mkdirSync(path.join(ws, ".2brain", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".2brain", "repo.yaml"),
      'type: 2brain.repo\nname: svc-alpha\nmemory_root: ".2brain/memory"\n',
      "utf8",
    );
    const ok = detect2brainRepo(ws, { policy: loadPolicy(ws, {}) });
    assert.equal(ok.managed, true);
    assert.equal(ok.delegated, true);
    assert.equal(ok.repoName, "svc-alpha");
    assert.equal(ok.memoryRoot, ".2brain/memory");

    // Disabled delegation keeps managed=true so .2brain/ direct writes stay blocked
    const disabled = detect2brainRepo(ws, { policy: loadPolicy(ws, { AGY_DREAM_2BRAIN: "0" }) });
    assert.equal(disabled.managed, true);
    assert.equal(disabled.delegated, false);
    assert.equal(is2brainManagedWriteTarget(ws, ".2brain/memory/facts/a.md", disabled, false), true);

    // Escaping memory_root fails closed
    fs.writeFileSync(path.join(ws, ".2brain", "repo.yaml"), 'name: svc-alpha\nmemory_root: "../escape"\n', "utf8");
    assert.deepEqual(detect2brainRepo(ws), { managed: false, reason: "invalid_memory_root" });

    // Symlinked repo.yaml fails closed
    const outside = path.join(ws, "outside.yaml");
    fs.writeFileSync(outside, "name: svc-alpha\n", "utf8");
    fs.rmSync(path.join(ws, ".2brain", "repo.yaml"));
    fs.symlinkSync(outside, path.join(ws, ".2brain", "repo.yaml"));
    assert.deepEqual(detect2brainRepo(ws), { managed: false, reason: "symlink_blocked" });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("applyChanges refuses direct writes to .2brain/ and 2brain-managed memory_root (E_2BRAIN_MANAGED)", () => {
  const ws = makeTempDir();
  const dataDir = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, ".2brain", "memory", "facts"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".2brain", "repo.yaml"),
      'type: 2brain.repo\nname: svc-beta\nmemory_root: ".2brain/memory"\n',
      "utf8",
    );
    const policy = loadPolicy(ws, { AGY_DREAM_MEMORY: `.2brain/memory${path.delimiter}.agents/memory` });

    const blocked = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".2brain/memory/facts/note.md", content: "# illegal direct write\n" }],
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "E_2BRAIN_MANAGED");

    // Non-2brain path (.agents/memory) in an in-repo workspace remains writable
    const allowed = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/local.md", content: "# local note\n" }],
    });
    assert.equal(allowed.ok, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("collect2brainWakeupRecall delegates dirty paths safely and falls back to docs/solutions on missing binary", () => {
  const ws = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, ".2brain", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".2brain", "repo.yaml"),
      'type: 2brain.repo\nname: svc-gamma\nmemory_root: ".2brain/memory"\n',
      "utf8",
    );
    fs.mkdirSync(path.join(ws, "docs", "solutions"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "docs", "solutions", "auth-fix.md"),
      "---\ntitle: Local Auth Fix\npathGlobs: [src/auth/**]\n---\nBody\n",
      "utf8",
    );
    const policy = loadPolicy(ws, {});

    let capturedArgs = null;
    const line = collectSessionRecall(ws, policy, {
      dirtyPaths: ["src/auth/login.rs", "../escape.rs", "/etc/passwd"],
      twoBrainSpawnFn: (_bin, args) => {
        capturedArgs = args;
        return {
          status: 0,
          stdout: JSON.stringify({
            wakeup: {
              matched_notes: [
                {
                  locator: "facts/auth-invariant.md",
                  title: "Auth Token Invariant",
                  matched_by: "code_ref",
                },
              ],
            },
          }),
          stderr: "",
        };
      },
    });
    assert.ok(Array.isArray(capturedArgs));
    assert.ok(capturedArgs.includes("--dirty-paths"));
    assert.ok(capturedArgs.includes("src/auth/login.rs"));
    assert.ok(!capturedArgs.includes("../escape.rs"), "must filter escaping dirty paths");
    assert.ok(!capturedArgs.includes("/etc/passwd"), "must filter absolute dirty paths");
    assert.match(line, /via 2brain/);
    assert.match(line, /facts\/auth-invariant\.md/);

    // Fail-open fallback when binary is missing
    const fallbackLine = collectSessionRecall(ws, policy, {
      dirtyPaths: ["src/auth/login.rs"],
      twoBrainSpawnFn: () => ({ error: Object.assign(new Error("not found"), { code: "ENOENT" }), status: null }),
    });
    assert.match(fallbackLine, /docs\/solutions\/auth-fix\.md/);
    assert.doesNotMatch(fallbackLine, /via 2brain/);

    // Direct unit check on empty dirty paths
    assert.equal(collect2brainWakeupRecall(ws, policy, { dirtyPaths: ["../bad"] }).ok, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("handoffTo2brainSleep rejects unsafe modes and non-2brain repos fail-closed", () => {
  const ws = makeTempDir();
  const dataDir = makeTempDir();
  try {
    const badMode = handoffTo2brainSleep({ wsRoot: ws, dataDir, mode: "safe-auto", exportContent: "" });
    assert.equal(badMode.ok, false);
    assert.equal(badMode.code, "E_UNSUPPORTED_SLEEP_MODE");

    const notManaged = handoffTo2brainSleep({ wsRoot: ws, dataDir, mode: "staged", exportContent: "" });
    assert.equal(notManaged.ok, false);
    assert.equal(notManaged.code, "E_NOT_2BRAIN_REPO");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("handleSessionStart adds 2brain sleep hint on actionable digest for 2brain-managed repo", () => {
  const ws = makeTempDir();
  const dataDir = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, ".2brain", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".2brain", "repo.yaml"),
      'type: 2brain.repo\nname: svc-hint\nmemory_root: ".2brain/memory"\n',
      "utf8",
    );
    writeFileAtomic(
      path.join(dataDir, "dream-digest.json"),
      JSON.stringify({
        surfaced: false,
        findings: [{ id: "f1", type: "dead-path", file: "docs/a.md", detail: "missing" }],
        countsByType: { "dead-path": 1 },
        delta: { sessionsWithNewSteps: 1 },
      }),
    );
    const res = handleSessionStart(
      { workspacePaths: [ws] },
      { dataDir, dirtyPaths: [], policy: loadPolicy(ws, { AGY_DREAM_RECALL: "0" }) },
    );
    assert.equal(res.action, "surfaced");
    const msg = res.output.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /2brain sleep run --mode staged/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("end-to-end live 2brain init --in-repo -> wakeup recall -> dream-audit sleep handoff", {
  skip: !has2brainBinary(),
}, () => {
  const ws = makeTempDir("agy-dream-2brain-live-");
  const dataDir = makeTempDir("agy-dream-2brain-data-");
  try {
    const gitInit = spawnSync("git", ["init", "-q", ws], { encoding: "utf8" });
    assert.equal(gitInit.status, 0);
    spawnSync("git", ["-C", ws, "config", "user.name", "test"], { encoding: "utf8" });
    spawnSync("git", ["-C", ws, "config", "user.email", "test@local"], { encoding: "utf8" });

    const tbInit = spawnSync("2brain", ["init", "--in-repo", ws, "--name", "demo-repo", "--json"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(tbInit.status, 0, `2brain init failed: ${tbInit.stderr}`);

    // Add a code-anchored fact matching src/auth.rs
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "auth.rs"), "pub fn verify_token() {}\n", "utf8");
    fs.writeFileSync(
      path.join(ws, ".2brain", "memory", "facts", "auth-token.md"),
      [
        "---",
        "type: fact",
        "title: Auth Token Invariant",
        "description: Always verify token signature before reading claims.",
        "status: current",
        "code_refs:",
        "  - path: src/auth.rs",
        "    symbol: verify_token",
        "---",
        "# Auth Token Invariant",
        "",
        "Token verification must run before claim parsing.",
        "",
      ].join("\n"),
      "utf8",
    );
    spawnSync("git", ["-C", ws, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", ws, "commit", "-q", "-m", "init demo repo"], { encoding: "utf8" });

    const policy = loadPolicy(ws, {});
    const recallLine = collectSessionRecall(ws, policy, { dirtyPaths: ["src/auth.rs"], twoBrainTimeoutMs: 5_000 });
    assert.match(recallLine, /via 2brain/);
    assert.match(recallLine, /facts\/auth-token\.md/);

    // Run agy-dream Tier-1 audit, then hand off via `dream-audit.mjs sleep --mode staged`
    const cycle = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(cycle.status, "completed");

    const cliRes = spawnSync(
      process.execPath,
      [AUDIT_BIN, "sleep", "--workspace", ws, "--data-dir", dataDir, "--mode", "staged", "--strict-grounding"],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(cliRes.status, 0, `dream-audit sleep failed: stdout=${cliRes.stdout} stderr=${cliRes.stderr}`);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.delegated, true);
    assert.equal(parsed.repoName, "demo-repo");
    assert.equal(parsed.status, "staged");
    assert.ok(typeof parsed.cycleId === "string" && parsed.cycleId.startsWith("sleep-demo-repo-"));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
