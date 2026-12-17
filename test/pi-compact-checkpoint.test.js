import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildCompactionInstructions,
  COMPACTION_NOTICE,
  createCompactionCheckpoint,
  hasMeaningfulEntriesAfterLatestCompaction,
} from "../src/pi/compact.js";
import { resolvePiPackageIndex } from "../src/pi/path.js";

const pi = await import(pathToFileURL(resolvePiPackageIndex()).href);

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content, stopReason = "stop", timestamp = Date.now()) {
  return { role: "assistant", content, api: "test", provider: "test", model: "test", usage, stopReason, timestamp };
}

test("compaction instructions bound repeated summaries and preserve user focus", () => {
  const instructions = buildCompactionInstructions("Prioritize the current UI bug.");
  assert.match(instructions, /^Prioritize the current UI bug\./);
  assert.match(instructions, /at most 4,000 output tokens/);
  assert.match(instructions, /consolidate the previous summary/);
  assert.match(instructions, /skill files, AGENTS\.md/);
});

test("a compaction freshness notice does not make the session compactable again", () => {
  const compaction = { type: "compaction", id: "compact", parentId: "answer" };
  const notice = { type: "custom_message", id: "notice", parentId: "compact", customType: "telepi-compaction-notice" };
  const model = { type: "model_change", id: "model", parentId: "notice" };
  assert.equal(hasMeaningfulEntriesAfterLatestCompaction([compaction, notice, model]), false);
  assert.equal(hasMeaningfulEntriesAfterLatestCompaction([compaction, notice, { type: "message", id: "next" }]), true);
  assert.equal(hasMeaningfulEntriesAfterLatestCompaction([{ type: "message", id: "first" }]), true);
});

// A compacted session keeps roughly keepRecentTokens of raw history, so an
// earlier question and its answer can sit directly above the next prompt. One
// local model re-answered that earlier exchange instead of the new request; the
// notice must name the next message as the work and forbid a re-answer.
test("the compaction notice points the agent at the next message", () => {
  assert.match(COMPACTION_NOTICE, /The next user message is new work\./);
  assert.match(COMPACTION_NOTICE, /Answer that message\./);
  assert.match(COMPACTION_NOTICE, /Do not re-send or re-answer a previous exchange/);
  assert.match(COMPACTION_NOTICE, /re-read the relevant file/);
  assert.doesNotMatch(COMPACTION_NOTICE, /answers you gave before compaction/);
});

test("compaction checkpoint keeps the exact model context without summarized history", () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "telepi-checkpoint-test-"));
  const cwd = process.cwd();
  try {
    const source = pi.SessionManager.create(cwd, sessionDir, { id: "source-session" });
    source.appendMessage({ role: "user", content: [{ type: "text", text: "discard me" }], timestamp: 1 });
    source.appendMessage(assistant([{ type: "text", text: "old answer" }], "stop", 2));
    const firstKeptEntryId = source.appendMessage({
      role: "user",
      content: [{ type: "text", text: "keep me" }],
      timestamp: 3,
    });
    source.appendMessage(assistant([
      { type: "toolCall", id: "call_keep", name: "read", arguments: { path: "x" } },
    ], "toolUse", 4));
    source.appendMessage({
      role: "toolResult",
      toolCallId: "call_keep",
      toolName: "read",
      content: [{ type: "text", text: "kept result" }],
      isError: false,
      timestamp: 5,
    });
    const compactionEntryId = source.appendCompaction("summary of discarded history", firstKeptEntryId, 100);
    source.appendCustomMessageEntry("telepi-compaction-notice", [{ type: "text", text: "freshness notice" }], false);

    const sourceFile = source.getSessionFile();
    const sourceContext = source.buildSessionContext();
    const result = createCompactionCheckpoint(pi.SessionManager, {
      sessionManager: source,
      sourceFile,
      sessionsDir: sessionDir,
      entityDir: cwd,
      sessionId: "checkpoint-session",
      now: new Date("2026-07-30T06:00:00.000Z"),
    });

    const checkpoint = pi.SessionManager.open(result.file, sessionDir, cwd);
    assert.deepEqual(checkpoint.buildSessionContext(), sourceContext);

    const rows = readFileSync(result.file, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(rows[0].id, "checkpoint-session");
    assert.equal(rows[0].parentSession, sourceFile);
    assert.equal(rows[1].id, firstKeptEntryId);
    assert.equal(rows[1].parentId, null);
    assert.equal(rows.find((row) => row.type === "compaction")?.id, compactionEntryId);
    assert.equal(rows.some((row) => JSON.stringify(row).includes("discard me")), false);
    assert.equal(rows.some((row) => JSON.stringify(row).includes("call_keep")), true);
    assert.ok(result.checkpointBytes < result.sourceBytes);
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("compaction checkpoint preserves baseline system tool loadout before firstKeptEntryId", () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "telepi-checkpoint-tools-"));
  const cwd = process.cwd();
  try {
    const source = pi.SessionManager.create(cwd, sessionDir, { id: "source-tools-session" });
    const initialTools = [
      { name: "read", description: "Read", parameters: {} },
      { name: "bash", description: "Bash", parameters: {} },
      { name: "edit", description: "Edit", parameters: {} },
      { name: "write", description: "Write", parameters: {} },
    ];
    source.appendMessage({
      role: "system",
      content: "sys",
      toolsAdded: initialTools,
      timestamp: 1,
    });
    source.appendMessage({ role: "user", content: [{ type: "text", text: "old prompt" }], timestamp: 2 });
    source.appendMessage(assistant([{ type: "text", text: "old reply" }], "stop", 3));
    const firstKeptEntryId = source.appendMessage({
      role: "user",
      content: [{ type: "text", text: "kept prompt" }],
      timestamp: 4,
    });
    // Mid-tail system delta before compaction should be folded into the baseline snapshot.
    source.appendMessage({
      role: "system",
      content: "",
      toolsAdded: [{ name: "generate_image", description: "Gen", parameters: {} }],
      timestamp: 5,
    });
    source.appendMessage(assistant([{ type: "text", text: "kept reply" }], "stop", 6));
    source.appendCompaction("summary", firstKeptEntryId, 100);

    const sourceFile = source.getSessionFile();
    const sourceContext = source.buildSessionContext();
    const result = createCompactionCheckpoint(pi.SessionManager, {
      sessionManager: source,
      sourceFile,
      sessionsDir: sessionDir,
      entityDir: cwd,
      sessionId: "checkpoint-tools-session",
      now: new Date("2026-12-04T06:00:00.000Z"),
    });

    const rows = readFileSync(result.file, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(rows[1].type, "message");
    assert.equal(rows[1].message.role, "system");
    assert.equal(rows[1].parentId, null);
    assert.equal(rows[2].id, firstKeptEntryId);
    assert.equal(rows[2].parentId, rows[1].id);

    const checkpoint = pi.SessionManager.open(result.file, sessionDir, cwd);
    assert.deepEqual(checkpoint.buildSessionContext(), sourceContext);

    // Append a post-checkpoint delta system message (like a newly installed extension)
    // and verify replaying role=system entries keeps all built-in tools intact.
    checkpoint.appendMessage({
      role: "system",
      content: "",
      toolsAdded: [{ name: "extra_tool", description: "Extra", parameters: {} }],
      timestamp: 7,
    });
    const active = new Set();
    for (const entry of checkpoint.getBranch()) {
      if (entry.type === "message" && entry.message?.role === "system") {
        for (const t of entry.message.toolsRemoved ?? []) active.delete(t.name);
        for (const t of entry.message.toolsAdded ?? []) active.add(t.name);
      }
    }
    for (const name of ["read", "bash", "edit", "write", "generate_image", "extra_tool"]) {
      assert.equal(active.has(name), true, `expected tool ${name} to remain active`);
    }
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});
