import assert from "node:assert/strict";
import test from "node:test";

import { compactWithRetry, isNetworkShapedCompactionError } from "../src/pi/compact.js";

test("a network-shaped summary failure is recognized", () => {
  assert.equal(isNetworkShapedCompactionError(new Error("Summarization failed: Connection error.")), true);
  assert.equal(isNetworkShapedCompactionError(new Error("fetch failed")), true);
  assert.equal(isNetworkShapedCompactionError(new Error("request timed out")), true);
  const coded = new Error("Summarization failed");
  coded.cause = Object.assign(new Error("connect ECONNREFUSED 10.0.0.7:8042"), { code: "ECONNREFUSED" });
  assert.equal(isNetworkShapedCompactionError(coded), true);
});

test("real compaction failures are not treated as network flaps", () => {
  assert.equal(isNetworkShapedCompactionError(new Error("Already compacted")), false);
  assert.equal(isNetworkShapedCompactionError(new Error("Compaction cancelled")), false);
  assert.equal(isNetworkShapedCompactionError(new Error("Nothing to compact (session too small)")), false);
  assert.equal(isNetworkShapedCompactionError(new Error("Summarization failed: response was not valid JSON")), false);
  assert.equal(isNetworkShapedCompactionError(undefined), false);
});

test("a network-shaped failure is retried once", async () => {
  const calls = [];
  const session = {
    async compact(instructions) {
      calls.push(instructions);
      if (calls.length === 1) throw new Error("Summarization failed: Connection error.");
      return { summary: "ok", firstKeptEntryId: "entry", tokensBefore: 10 };
    },
  };
  const logs = [];
  const result = await compactWithRetry(session, "instructions", {
    retryDelayMs: 0,
    log: (line) => logs.push(line),
  });
  assert.equal(calls.length, 2);
  assert.equal(result.summary, "ok");
  assert.match(logs[0], /retrying once/);
});

test("a real failure is not retried", async () => {
  let calls = 0;
  const session = {
    async compact() {
      calls += 1;
      throw new Error("Compaction cancelled");
    },
  };
  await assert.rejects(
    compactWithRetry(session, "instructions", { retryDelayMs: 0, log: () => {} }),
    /Compaction cancelled/,
  );
  assert.equal(calls, 1);
});

test("a second network-shaped failure is reported, not retried again", async () => {
  let calls = 0;
  const session = {
    async compact() {
      calls += 1;
      throw new Error(`Summarization failed: Connection error. (attempt ${calls})`);
    },
  };
  await assert.rejects(
    compactWithRetry(session, "instructions", { retryDelayMs: 0, log: () => {} }),
    /attempt 2/,
  );
  assert.equal(calls, 2);
});
