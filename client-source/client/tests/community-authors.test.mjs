import assert from "node:assert/strict";
import test from "node:test";
import { communityAuthors } from "../src/community-authors.ts";

test("community messages identify an account across devices and distinguish members sharing a nickname", () => {
  const members = [
    {user_id: "self", username: "my-acct", nickname: "민서"},
    {user_id: "peer", username: "their-acct", nickname: "민서"},
  ];
  const self = {userId: "self", username: "my-acct", deviceId: "phone"};
  const authors = communityAuthors(members, self, [{device_id: "laptop"}], {
    first: "peer", second: "peer", former: "left-user",
  });
  assert.equal(authors.get("phone"), authors.get("laptop"));
  assert.equal(authors.get("first"), authors.get("second"));
  assert.equal(authors.get("first").label, authors.get("phone").label);
  assert.notEqual(authors.get("first").userId, authors.get("phone").userId);
  assert.equal(authors.get("first").username, "their-acct");
  assert.equal(authors.get("first").initial, "민");
  assert.equal(authors.has("former"), false);
  assert.equal(authors.has("unmapped"), false);
  assert.equal(communityAuthors([], self, [], {}).get("phone").label, "my-acct");
});
