import assert from "node:assert/strict";
import test from "node:test";
import { calendarDayLabel, formatConversationTime, formatTime, withinAuthorRun } from "../src/conversation-time.ts";

test("only the first message of each local calendar day gets a divider", () => {
  const justBefore = new Date(2026, 11, 31, 23, 59).toISOString();
  const justAfter = new Date(2027, 0, 1, 0, 1).toISOString();
  assert.match(calendarDayLabel(justBefore), /2026/);
  assert.match(calendarDayLabel(justAfter, justBefore), /2027/);
  assert.equal(calendarDayLabel(justAfter, justAfter), "");
  assert.equal(formatConversationTime(justBefore, new Date(justAfter)), "어제");
  assert.equal(calendarDayLabel(null), "");
  assert.equal(calendarDayLabel("invalid date"), "");
});

test("old and current server timestamps describe the same instant", () => {
  const legacy = "2026-11-25T15:01:00.235678";
  const seoul = "2026-11-26T00:01:00.235678+09:00";
  assert.equal(calendarDayLabel(legacy, seoul), "");
  assert.equal(formatTime(legacy), formatTime(seoul));
  assert.match(formatConversationTime(legacy, new Date(2028, 1, 1)), /2026/);
});

test("author runs stop at local midnight, five elapsed minutes, or missing chronology", () => {
  const start = new Date(2026, 11, 1, 10).toISOString();
  const legacy = start.replace(/Z$/, "");
  const after = ms => new Date(Date.parse(start) + ms).toISOString();
  assert.equal(withinAuthorRun(start, legacy), true);
  assert.equal(withinAuthorRun(after(299_999), legacy), true);
  assert.equal(withinAuthorRun(after(300_000), start), false);
  assert.equal(withinAuthorRun(after(-1), legacy), false);
  assert.equal(withinAuthorRun(new Date(2026, 11, 2, 0, 1).toISOString(),
    new Date(2026, 11, 1, 23, 59).toISOString()), false);
  assert.equal(withinAuthorRun(null, start), false);
  assert.equal(withinAuthorRun(start, "invalid"), false);
});
