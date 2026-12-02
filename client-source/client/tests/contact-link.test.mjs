import assert from "node:assert/strict";
import test from "node:test";
import { contactFromHash, parseContactFragment, shareableContactUrl } from "../src/contact-link.ts";

test("contact notices distinguish unrelated anchors and damaged links without echoing their contents", () => {
  for (const hash of ["#settings", "#contact-preferences", ""]) assert.equal(parseContactFragment(hash), null);
  for (const hash of ["#contact", "#contact=", "#contact=ab", "#contact=friend&extra=omitted"])
    assert.deepEqual(parseContactFragment(hash), {kind: "invalid"});
  assert.deepEqual(parseContactFragment("#contact=My.Friend"), {kind: "contact", handle: "my.friend"});
});

test("a contact fragment accepts one complete account handle", () => {
  assert.equal(contactFromHash("#contact=Mi.Na_42"), "mi.na_42");
  for (const hash of ["", "#contact=a", "#other=name", "#contact=name&code=extra",
    "#contact=https://messenger.example", "#contact=@someone", "#contact=" + "x".repeat(65)]) {
    assert.equal(contactFromHash(hash), null);
  }
});

test("shared links contain only the service origin and handle, and stay off loopback and native clients", t => {
  const window = {location: new URL("https://messenger.example:8443/admin?test=old#other")};
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {value: window, configurable: true});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  });
  assert.equal(shareableContactUrl("Mi.Na_42"), "https://messenger.example:8443/#contact=mi.na_42");
  assert.equal(shareableContactUrl("name&extra=true"), null);
  window.__TAURI_INTERNALS__ = {};
  assert.equal(shareableContactUrl("someone"), null);
  delete window.__TAURI_INTERNALS__;
  for (const base of ["http://messenger.example", "https://tauri.localhost", "https://localhost.",
    "https://127.0.0.2:1425", "https://[::1]", "https://[::ffff:127.0.0.1]", "https://0.0.0.0"]) {
    window.location = new URL(base);
    assert.equal(shareableContactUrl("someone"), null, base);
  }
});

test("only a local messenger can use a configured canonical Tailscale HTTPS origin", t => {
  const window = {location: new URL("http://127.0.0.1:1425/admin?other=value")};
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {value: window, configurable: true});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  });
  const origin = "https://akfes-2.group42.ts.net";
  assert.equal(shareableContactUrl("Friend.23", origin), origin + "/#contact=friend.23");
  for (const bad of [undefined, null, "", origin + "/", origin + ":443", origin + "#test",
    origin + "?invite=42", origin + ".other.org", "https://me@akfes-2.group42.ts.net",
    "https://-host.group.ts.net", "https://a.b.c.ts.net", "http://a.b.ts.net", "https://A.b.ts.net"]) {
    assert.equal(shareableContactUrl("friend", bad), null);
  }
  window.location = new URL("http://tauri.localhost/");
  window.__TAURI_INTERNALS__ = {};
  assert.equal(shareableContactUrl("friend", origin), origin + "/#contact=friend");
  delete window.__TAURI_INTERNALS__;
  window.location = new URL("https://original.example/login");
  assert.equal(shareableContactUrl("friend", origin), "https://original.example/#contact=friend");
  window.location = new URL("http://127.example.org/login");
  assert.equal(shareableContactUrl("friend", origin), null);
});
