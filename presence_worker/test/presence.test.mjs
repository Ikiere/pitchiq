import test from "node:test";
import assert from "node:assert/strict";
import { countUniqueClients, isOriginAllowed, sanitizeClientId } from "../src/helpers.js";

test("sanitizeClientId accepts valid UUID-like IDs and rejects invalid ones", () => {
  assert.equal(sanitizeClientId("user_12345678-abcd"), "user_12345678-abcd");
  assert.equal(sanitizeClientId("short"), null);
  assert.equal(sanitizeClientId("bad spaces!"), null);
  assert.equal(sanitizeClientId("x".repeat(65)), null);
});

test("isOriginAllowed permits configured GitHub Pages and localhost origins only", () => {
  const allowed = "https://ikiere.github.io,http://127.0.0.1,http://localhost";
  assert.equal(isOriginAllowed("https://ikiere.github.io", allowed), true);
  assert.equal(isOriginAllowed("http://127.0.0.1:54321", allowed), true);
  assert.equal(isOriginAllowed("http://localhost:8000", allowed), true);
  assert.equal(isOriginAllowed("https://evil.example", allowed), false);
  assert.equal(isOriginAllowed("not-a-url", allowed), false);
});

test("countUniqueClients deduplicates multi-tab sessions and ignores closed sockets", () => {
  const sockets = [
    { readyState: 1, deserializeAttachment: () => ({ clientId: "client-aaaaaaaa" }) },
    { readyState: 1, deserializeAttachment: () => ({ clientId: "client-aaaaaaaa" }) },
    { readyState: 1, deserializeAttachment: () => ({ clientId: "client-bbbbbbbb" }) },
    { readyState: 3, deserializeAttachment: () => ({ clientId: "client-cccccccc" }) },
  ];
  assert.equal(countUniqueClients(sockets, 1, 0), 2);
});
