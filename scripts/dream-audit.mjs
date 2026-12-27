// agy-dream — Tier-1 deterministic drift auditor, worker FSM, and safe apply/restore CLI.
// Zero external dependencies; never mutates audit-only human policy files.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collect2brainWakeupRecall,
  detect2brainRepo,
  handoffTo2brainSleep,
  is2brainManagedWriteTarget,
} from "./dream-2brain.mjs";
import { auditWorkspace, renderMarkdownReport, verifyClaimGrounding } from "./dream-drift.mjs";
import {
  isLockHeld,
  loadPolicy,
  readJsonFileSafe,
  readJsonlSafe,
  readLastConsolidatedAt,
  readPluginVersion,
  resolveWorkspaceDataDir,
  sha256Text,
  writeFileAtomic,
} from "./dream-lib.mjs";
import {
  addTombstone,
  applyChanges,
  exportBundle,
  ingestSession,
  restoreBackup,
  runDreamCycle,
  runDreamCycleAsync,
} from "./dream-ops.mjs";
import { collectTargetFiles } from "./dream-paths.mjs";

export {
  addTombstone,
  applyChanges,
  auditWorkspace,
  collect2brainWakeupRecall,
  collectTargetFiles,
  detect2brainRepo,
  exportBundle,
  handoffTo2brainSleep,
  ingestSession,
  is2brainManagedWriteTarget,
  renderMarkdownReport,
  restoreBackup,
  runDreamCycle,
  runDreamCycleAsync,
  verifyClaimGrounding,
};

const PLUGIN_VERSION = readPluginVersion(import.meta.url);
const VALID_CMDS = new Set(["audit", "status", "apply", "restore", "tombstone", "ingest", "export", "sleep"]);
const BOOL_FLAG_MAP = new Map([
  ["--help", "help"],
  ["-h", "help"],
  ["--json", "json"],
  ["--worker", "worker"],
  ["--reset-delta", "resetDelta"],
  ["--allow-large-shrink", "allowLargeShrink"],
  ["--strict-grounding", "strictGrounding"],
]);
const VALUE_FLAG_MAP = new Map([
  ["--workspace", "workspace"],
  ["--data-dir", "dataDir"],
  ["--plan", "planPath"],
  ["--reason", "reason"],
  ["--text", "text"],
  ["--id", "conversationId"],
  ["--format", "format"],
  ["--out", "outPath"],
  ["--mode", "mode"],
]);

const CLI_USAGE = [
  "Usage: node dream-audit.mjs <command> [options]",
  "Commands: audit (default), status, ingest <transcript.jsonl>, export [--format jsonl|json|markdown] [--out <file>], sleep [--mode dry-run|staged] [--strict-grounding], apply --plan <file>, restore [id|latest], tombstone <id|sha256> | --text <line>",
  "Options: --workspace <dir> --data-dir <dir> --json --worker --reset-delta --allow-large-shrink --strict-grounding --mode <dry-run|staged> --reason <str> --text <str> --id <cid> --format <fmt> --out <file>",
].join("\n");

function createDefaultCliOpts() {
  return {
    cmd: "",
    positional: [],
    json: false,
    worker: false,
    resetDelta: false,
    allowLargeShrink: false,
    strictGrounding: false,
    help: false,
    workspace: process.cwd(),
    error: "",
  };
}

export function parseCliArgs(argv) {
  const opts = createDefaultCliOpts();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const boolKey = BOOL_FLAG_MAP.get(arg);
    if (boolKey) {
      opts[boolKey] = true;
      continue;
    }
    const valKey = VALUE_FLAG_MAP.get(arg);
    if (valKey) {
      if (i + 1 >= argv.length) {
        opts.error = `Missing value for ${arg}`;
        return opts;
      }
      opts[valKey] = argv[++i];
      continue;
    }
    if (arg.startsWith("-")) {
      opts.error = `Unknown option: ${arg}`;
      return opts;
    }
    if (!opts.cmd) opts.cmd = arg;
    else opts.positional.push(arg);
  }
  if (!opts.cmd) opts.cmd = "audit";
  if (!opts.help && !VALID_CMDS.has(opts.cmd)) {
    opts.error = `Unknown command: ${opts.cmd}`;
    return opts;
  }
  opts.workspace = path.resolve(opts.workspace);
  return opts;
}

function countBackupsSafe(backupsRoot) {
  try {
    if (!fs.existsSync(backupsRoot)) return 0;
    return fs.readdirSync(backupsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
  } catch {
    return 0;
  }
}

function summarizeSessionPending(sessions, lastConsolidatedMs) {
  const latestById = new Map();
  for (const row of sessions) {
    const cid = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
    if (!cid) continue;
    const seen = Number(row.lastSeenAt) || 0;
    if (seen > (latestById.get(cid) || 0)) latestById.set(cid, seen);
  }
  const pendingSessions = [...latestById.values()].filter((seen) => seen > lastConsolidatedMs).length;
  return { distinctSessions: latestById.size, pendingSessions };
}

function handleStatusCommand(opts, dataDir, policy) {
  const digest = readJsonFileSafe(path.join(dataDir, "dream-digest.json"));
  const sessions = readJsonlSafe(path.join(dataDir, "sessions.jsonl"));
  const tombstones = readJsonlSafe(path.join(dataDir, "tombstones.jsonl"));
  const deltaRows = readJsonlSafe(path.join(dataDir, "delta-latest.jsonl"));
  const lastConsolidatedMs = readLastConsolidatedAt(dataDir);
  const lockHeld = isLockHeld(path.join(dataDir, ".consolidate-lock"), Date.now(), policy.lockStaleMs);
  const { distinctSessions, pendingSessions } = summarizeSessionPending(sessions, lastConsolidatedMs);

  const out = {
    pluginVersion: PLUGIN_VERSION,
    workspace: opts.workspace,
    dataDir,
    sessionsLogged: sessions.length,
    distinctSessions,
    pendingSessions,
    lastConsolidatedAt: lastConsolidatedMs > 0 ? new Date(lastConsolidatedMs).toISOString() : null,
    lockHeld,
    tombstonesCount: tombstones.length,
    deltaRecords: deltaRows.length,
    backupsCount: countBackupsSafe(path.join(dataDir, "backups")),
    twoBrain: detect2brainRepo(opts.workspace, { policy }),
    latestDigest: digest,
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

function handleExportCommand(opts, dataDir) {
  const res = exportBundle({ wsRoot: opts.workspace, dataDir, format: opts.format || "jsonl" });
  if (!res.ok) {
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return 1;
  }
  if (opts.outPath) {
    const outAbs = path.resolve(opts.outPath);
    writeFileAtomic(outAbs, res.content);
    process.stdout.write(`${JSON.stringify({ ok: true, format: res.format, outPath: outAbs })}\n`);
  } else {
    process.stdout.write(res.content);
  }
  return 0;
}

function handleTombstoneCommand(opts, dataDir) {
  const hasText = typeof opts.text === "string" && Boolean(opts.text.trim());
  const target = opts.positional[0] || "";
  const hash = hasText ? sha256Text(opts.text.trim()) : target.startsWith("sha256:") ? target.slice(7) : target;
  const res = addTombstone({ dataDir, hash, reason: opts.reason });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return res.ok ? 0 : 1;
}

function handleSleepCommand(opts, dataDir, policy) {
  const exp = exportBundle({ wsRoot: opts.workspace, dataDir, format: "jsonl" });
  if (!exp.ok) {
    process.stdout.write(`${JSON.stringify(exp)}\n`);
    return 1;
  }
  const res = handoffTo2brainSleep({
    wsRoot: opts.workspace,
    dataDir,
    policy,
    exportContent: exp.content,
    mode: opts.mode || "staged",
    strictGrounding: Boolean(opts.strictGrounding),
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  return res.ok ? 0 : 1;
}

function handleApplyCommand(opts, dataDir, policy) {
  const plan = opts.planPath ? readJsonFileSafe(path.resolve(opts.planPath)) : null;
  const changes = Array.isArray(plan) ? plan : plan?.changes;
  const res = applyChanges({
    wsRoot: opts.workspace,
    dataDir,
    policy,
    changes,
    allowLargeShrink: Boolean(opts.allowLargeShrink),
    strictGrounding: Boolean(opts.strictGrounding),
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  return res.ok ? 0 : 1;
}

async function handleAuditCommand(opts, dataDir, policy) {
  const res = await runDreamCycleAsync({ wsRoot: opts.workspace, dataDir, policy, resetDelta: opts.resetDelta });
  if (opts.worker) return res.status === "error" ? 1 : 0;
  if (opts.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  else if (res.status === "completed") process.stdout.write(renderMarkdownReport(res.digest));
  else process.stdout.write(`${JSON.stringify(res)}\n`);
  return res.status === "error" ? 1 : 0;
}

function handleIngestCommand(opts, dataDir) {
  const res = ingestSession({
    dataDir,
    transcriptPath: opts.positional[0] || "",
    conversationId: opts.conversationId || "",
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return res.ok ? 0 : 1;
}

function handleRestoreCommand(opts, dataDir) {
  const res = restoreBackup({ wsRoot: opts.workspace, dataDir, backupId: opts.positional[0] || "latest" });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  return res.ok ? 0 : 1;
}

const CLI_COMMAND_HANDLERS = {
  status: handleStatusCommand,
  ingest: handleIngestCommand,
  export: handleExportCommand,
  sleep: handleSleepCommand,
  tombstone: handleTombstoneCommand,
  apply: handleApplyCommand,
  restore: handleRestoreCommand,
  audit: handleAuditCommand,
};

async function dispatchCliCommand(opts, dataDir, policy) {
  const handler = CLI_COMMAND_HANDLERS[opts.cmd] ?? handleAuditCommand;
  return handler(opts, dataDir, policy);
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      process.stdout.write(`${CLI_USAGE}\n`);
      return 0;
    }
    if (opts.error) {
      process.stdout.write(`${JSON.stringify({ ok: false, code: "E_USAGE", error: opts.error })}\n`);
      return 2;
    }
    const policy = loadPolicy(opts.workspace);
    const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : resolveWorkspaceDataDir(opts.workspace);
    return await dispatchCliCommand(opts, dataDir, policy);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  runCli().then((code) => {
    process.exitCode = code;
  });
}
