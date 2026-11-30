import assert from "node:assert/strict";
import test from "node:test";

import { retryTelegramStartupCall } from "../src/telegram/adapter.js";

test("a transient startup fetch is retried with backoff", async () => {
  const delays = [];
  const logs = [];
  let calls = 0;
  const result = await retryTelegramStartupCall(async () => {
    calls += 1;
    if (calls < 3) throw new TypeError("fetch failed");
    return { username: "bot" };
  }, {
    sleepFn: async (ms) => delays.push(ms),
    log: (line) => logs.push(line),
  });

  assert.deepEqual(result, { username: "bot" });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 2000]);
  assert.match(logs[0], /attempt 1.*retrying in 1000ms.*fetch failed/);
});

test("a permanent startup error is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    retryTelegramStartupCall(async () => {
      calls += 1;
      throw new Error("Telegram getMe failed: Unauthorized");
    }, { sleepFn: async () => {}, log: () => {} }),
    /Unauthorized/,
  );
  assert.equal(calls, 1);
});

test("startup retries stop at the attempt limit", async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(
    retryTelegramStartupCall(async () => {
      calls += 1;
      throw new Error("Connection error.");
    }, {
      attempts: 3,
      sleepFn: async (ms) => delays.push(ms),
      log: () => {},
    }),
    /Connection error/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 2000]);
});
