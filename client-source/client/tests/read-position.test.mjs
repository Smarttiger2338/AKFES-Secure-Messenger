import assert from "node:assert/strict";
import test from "node:test";
import { compareMessagePositions, receiptCoversMessage } from "../src/read-position.ts";

test("a receipt never acknowledges a later message in the same millisecond", () => {
  const read = "2026-11-24T09:00:00.120003+09:00";
  assert.equal(receiptCoversMessage(read, "m", "2026-11-24T00:00:00.120002Z", "z"), true);
  assert.equal(receiptCoversMessage(read, "m", "2026-11-24T00:00:00.120004Z", "a"), false);
});

test("matching timestamps follow logical message order, including legacy receipts", () => {
  const stamp = "2026-11-24T00:00:00.5";
  const utc = "2026-11-24T00:00:00.500000Z";
  assert.equal(compareMessagePositions(stamp, "b", utc, "b"), 0);
  assert.equal(receiptCoversMessage(stamp, "b", utc, "a"), true);
  assert.equal(receiptCoversMessage(stamp, "b", utc, "c"), false);
  assert.equal(receiptCoversMessage(stamp, undefined, utc, "c"), true);
  assert.equal(receiptCoversMessage(null, null, utc, "c"), false);
});
