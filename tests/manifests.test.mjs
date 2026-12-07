import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleSessionStart, handleStop } from "../scripts/dream-hook.mjs";
import {
  appendJsonlSafe,
  commitLock,
  readJsonFileSafe,
  readJsonlSafe,
  tryAcquireLock,
  writeFileAtomic,
} from "../scripts/dream-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST_PATH_SENTINEL = `/${"root"}/`;

function makeTempDir(prefix = "agy-dream-hook-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("plugin.json adheres to schema v1, 1x quota invariant (no agents/), and clean prompts", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  assert.equal(manifest.name, "agy-dream");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.logo);
  assert.equal(fs.existsSync(path.join(ROOT, manifest.logo)), true);
  assert.equal(manifest.license, "MIT");
  assert.ok(!manifest.description.includes(HOST_PATH_SENTINEL));
  assert.equal(fs.existsSync(path.join(ROOT, "agents")), false, "no custom agents dir (1x quota invariant)");
  assert.ok(
    !manifest.suggestedPrompts.some((p) => /low-confidence/i.test(p)),
    "prompts must not suggest accepting low-confidence ops",
  );
});

function assertStrictYamlFrontmatter(frontmatter, label) {
  const lines = frontmatter.split(/\r?\n/);
  let blockIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (blockIndent >= 0) {
      if (indent > blockIndent) continue;
      blockIndent = -1;
    }
    const kv = /^([ \t]*)([A-Za-z0-9_-]+):(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (!kv) continue;
    const key = kv[2];
    const rawVal = (kv[3] ?? "").trim();
    if (!rawVal) continue;
    if (/^[>|][+-]?\d*$/.test(rawVal) || /^[>|]\d+[+-]?$/.test(rawVal)) {
      blockIndent = kv[1].length;
      continue;
    }
    const isQuoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
    if (isQuoted) continue;
    assert.equal(
      /:(?:\s|$)/.test(rawVal),
      false,
      `${label} frontmatter field "${key}" contains unquoted ":" followed by space/EOL (breaks strict YAML parsers such as agy 1.3.5); quote it or use ">-"`,
    );
    assert.equal(
      /\s#/.test(rawVal),
      false,
      `${label} frontmatter field "${key}" contains unquoted " #" (treated as YAML comment); quote it or use ">-"`,
    );
  }
}

test("skills/dream/SKILL.md has valid strict-YAML CRLF-safe frontmatter, IDE fallback, and <= 24 KB size", () => {
  const skillPath = path.join(ROOT, "skills", "dream", "SKILL.md");
  const raw = fs.readFileSync(skillPath, "utf8");
  assert.ok(Buffer.byteLength(raw, "utf8") <= 24 * 1024);
  const lines = raw.split(/\r?\n/);
  assert.equal(lines[0].trim(), "---");
  const endIdx = lines.slice(1).findIndex((l) => l.trim() === "---");
  assert.ok(endIdx > 0, "closing frontmatter delimiter present");
  assertStrictYamlFrontmatter(lines.slice(1, endIdx + 1).join("\n"), "skills/dream/SKILL.md");
  assert.throws(
    () => assertStrictYamlFrontmatter("name: demo\ndescription: A (CLI, WSL): breaks YAML", "fixture"),
    /unquoted ":"/,
  );
  assert.match(raw, /^name:\s*dream\s*$/m);
  assert.match(raw, /^compatibility:\s*.+/m);
  assert.match(raw, /standalone.*IDE|inline fallback/i, "must document IDE fallback for invoke_subagent");
});

test("hooks.json declares only SessionStart and Stop with working inline ESM loaders (hit + isolated miss)", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
  const lifecycle = hooks["agy-dream-lifecycle"];
  assert.ok(lifecycle);
  assert.deepEqual(Object.keys(lifecycle).sort(), ["SessionStart", "Stop"]);
  assert.equal(lifecycle.PreToolUse, undefined, "zero active PreToolUse hooks");
  assert.equal(lifecycle.PreInvocation, undefined, "zero active PreInvocation hooks");

  const isolated = makeTempDir("agy-dream-isolated-");
  try {
    for (const eventName of ["SessionStart", "Stop"]) {
      const cmd = lifecycle[eventName][0].command;
      assert.ok(!cmd.includes("$PLUGIN_ROOT"), `${eventName} must not shell-expand $PLUGIN_ROOT`);
      assert.ok(!cmd.includes(".agents"), `${eventName} must not fall back to untrusted workspace .agents/plugins`);
      assert.ok(cmd.includes("dream-hook.mjs"), `${eventName} targets scripts/dream-hook.mjs`);

      const hit = spawnSync(cmd, {
        shell: true,
        cwd: isolated,
        env: { ...process.env, PLUGIN_ROOT: ROOT, PLUGIN_DATA: path.join(isolated, "pdata") },
        input: JSON.stringify({ conversationId: "test-1", isSubagent: true }),
        encoding: "utf8",
        timeout: 8000,
      });
      assert.equal(hit.status, 0, `${eventName} hit failed: ${hit.stderr}`);
      assert.deepEqual(JSON.parse(hit.stdout.trim()), {});

      const miss = spawnSync(cmd, {
        shell: true,
        cwd: isolated,
        env: {
          PATH: process.env.PATH,
          HOME: isolated,
          USERPROFILE: isolated,
          GEMINI_HOME: path.join(isolated, ".gemini"),
        },
        input: "{}",
        encoding: "utf8",
        timeout: 8000,
      });
      assert.equal(miss.status, 0, `${eventName} miss failed: ${miss.stderr}`);
      assert.deepEqual(JSON.parse(miss.stdout.trim()), {});
    }
  } finally {
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test("handleStop enforces subagent/transcript/UNC skip, 3-gate funnel, crashed-lock recovery, live lock_held, and burst throttle", () => {
  const ws = makeTempDir("agy-dream-stop-ws-");
  const dataDir = makeTempDir("agy-dream-stop-data-");
  try {
    assert.equal(handleStop({ isSubagent: true, workspacePaths: [ws] }, { dataDir }).reason, "subagent");
    assert.equal(handleStop({ workspacePaths: ["\\\\wsl$\\Ubuntu\\repo"] }, { dataDir }).reason, "no_workspace");

    // Subagent transcript without isSubagent flag must still be skipped (P2-3)
    const subTp = path.join(ws, "sub-t.jsonl");
    fs.writeFileSync(
      subTp,
      `${JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "not actually sent by the user" })}\n`,
      "utf8",
    );
    assert.equal(
      handleStop({ conversationId: "c-sub", transcriptPath: subTp, workspacePaths: [ws] }, { dataDir }).reason,
      "subagent",
    );
    assert.equal(readJsonlSafe(path.join(dataDir, "sessions.jsonl")).length, 0);

    const t0 = 1_700_000_000_000;
    const dispatched = [];
    const spawnWorker = (w, d) => dispatched.push({ w, d });

    // Record 1 session -> session_gate
    const r1 = handleStop(
      { conversationId: "c-cur", transcriptPath: path.join(ws, "t0.jsonl"), workspacePaths: [ws] },
      { dataDir, nowMs: t0, spawnWorker },
    );
    assert.equal(r1.reason, "session_gate");
    assert.equal(readJsonlSafe(path.join(dataDir, "sessions.jsonl")).length, 1);

    // Immediate next turn -> scan_throttle
    const r2 = handleStop(
      { conversationId: "c-cur", transcriptPath: path.join(ws, "t0.jsonl"), workspacePaths: [ws] },
      { dataDir, nowMs: t0 + 1000, spawnWorker },
    );
    assert.equal(r2.reason, "scan_throttle");

    // Seed 3 more distinct sessions (with c-cur that makes 4; + c-live = 5 -> triggers on the 5th!)
    const sessionsPath = path.join(dataDir, "sessions.jsonl");
    for (let i = 1; i <= 3; i += 1) {
      appendJsonlSafe(sessionsPath, {
        conversationId: `c-${i}`,
        transcriptPath: path.join(ws, `t${i}.jsonl`),
        lastSeenAt: t0 + 1000 * i,
      });
    }

    // Active live lock -> lock_held (NOT time_gate!) (P1-2)
    const lockPath = path.join(dataDir, ".consolidate-lock");
    tryAcquireLock(lockPath, { nowMs: t0 + 14 * 60 * 1000, pid: 2222, isAlive: () => true });
    const rHeld = handleStop(
      { conversationId: "c-live", transcriptPath: path.join(ws, "live.jsonl"), workspacePaths: [ws] },
      { dataDir, nowMs: t0 + 15 * 60 * 1000, spawnWorker, isAlive: (p) => p === 2222 },
    );
    assert.equal(rHeld.reason, "lock_held");

    // Crashed worker (dead PID 2222 left lock behind, no .last-consolidated) -> dispatches cleanly! (P1-2)
    const rRecovered = handleStop(
      { conversationId: "c-live", transcriptPath: path.join(ws, "live.jsonl"), workspacePaths: [ws] },
      { dataDir, nowMs: t0 + 15 * 60 * 1000 + 500, spawnWorker, isAlive: () => false },
    );
    assert.equal(rRecovered.action, "dispatched");
    assert.equal(dispatched.length, 1);

    // Rapid second Stop right after dispatch hits scan_throttle instead of spawning a duplicate worker (P2-1)
    const rBurst = handleStop(
      { conversationId: "c-live-b", transcriptPath: path.join(ws, "liveb.jsonl"), workspacePaths: [ws] },
      { dataDir, nowMs: t0 + 15 * 60 * 1000 + 800, spawnWorker, isAlive: () => false },
    );
    assert.equal(rBurst.reason, "scan_throttle");
    assert.equal(dispatched.length, 1);

    // Commit lock at t1 -> next turn within 24h hits time_gate
    const t1 = t0 + 20 * 60 * 1000;
    commitLock(lockPath, { nowMs: t1 });
    const rTime = handleStop(
      { conversationId: "c-live2", transcriptPath: path.join(ws, "live2.jsonl"), workspacePaths: [ws] },
      { dataDir, nowMs: t1 + 60_000, spawnWorker },
    );
    assert.equal(rTime.reason, "time_gate");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("handleSessionStart emits valid 1-line injectSteps once and becomes idempotent after surfacing", () => {
  const ws = makeTempDir("agy-dream-start-ws-");
  const dataDir = makeTempDir("agy-dream-start-data-");
  try {
    const r0 = handleSessionStart({ workspacePaths: [ws] }, { dataDir });
    assert.equal(r0.reason, "no_digest");
    assert.deepEqual(r0.output, {});

    const digestPath = path.join(dataDir, "dream-digest.json");
    writeFileAtomic(
      digestPath,
      JSON.stringify({
        surfaced: false,
        findings: [{ id: "dead-path-1", type: "dead-path" }],
        countsByType: { "dead-path": 1 },
        delta: { sessionsWithNewSteps: 3 },
      }),
    );

    const r1 = handleSessionStart({ workspacePaths: [ws] }, { dataDir });
    assert.equal(r1.action, "surfaced");
    assert.equal(r1.output.injectSteps.length, 1);
    const msg = r1.output.injectSteps[0].systemMessage.systemMessage;
    const manifestVer = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8")).version;
    assert.match(
      msg,
      new RegExp(
        `^\\[Dream agy-dream@${manifestVer.replace(/\./g, "\\.")}\\] 1 drift finding \\(1 dead-path\\); 3 new sessions in delta \\(evidence only — verify against live files\\)\\. Run /dream`,
      ),
    );
    assert.equal(readJsonFileSafe(digestPath).surfaced, true);

    const r2 = handleSessionStart({ workspacePaths: [ws] }, { dataDir });
    assert.equal(r2.reason, "already_surfaced");
    assert.deepEqual(r2.output, {});
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
