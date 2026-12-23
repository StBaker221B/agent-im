import test from "node:test";
import assert from "node:assert/strict";
import {
  buildOriginPolicy,
  extraAllowedOrigins,
  hostMatchesLocalAddress,
  requestOriginMatchesHost,
} from "../origin-policy.mjs";

test("configured origins also allow their Host headers for LAN access", () => {
  const { allowedHosts, allowedOrigins } = buildOriginPolicy({
    hostName: "0.0.0.0",
    port: 8790,
    extraOrigins: ["http://192.168.1.12:8790", "http://app.lan:8790"],
  });
  assert.equal(allowedHosts.has("192.168.1.12:8790"), true);
  assert.equal(allowedHosts.has("app.lan:8790"), true);
  assert.equal(allowedHosts.has("127.0.0.1:8790"), true);
  assert.equal(allowedHosts.has("localhost:8790"), true);
  assert.equal(allowedHosts.has("[::1]:8790"), true);
  assert.equal(allowedOrigins.has("http://192.168.1.12:8790"), true);
  assert.equal(allowedOrigins.has("http://app.lan:8790"), true);
  assert.equal(allowedOrigins.has("http://127.0.0.1:8790"), true);
  assert.equal(allowedHosts.has("evil.example:8790"), false);
  assert.equal(allowedOrigins.has("http://evil.example:8790"), false);
});

test("extraAllowedOrigins trims entries, drops empty values, and ignores invalid origins for hosts", () => {
  assert.deepEqual(extraAllowedOrigins(" http://a.example:8790 , , https://b.example/ "), [
    "http://a.example:8790",
    "https://b.example/",
  ]);
  const { allowedHosts, allowedOrigins } = buildOriginPolicy({
    hostName: "127.0.0.1",
    port: 8790,
    extraOrigins: extraAllowedOrigins("http://a.example:8790,not a url"),
  });
  assert.equal(allowedHosts.has("a.example:8790"), true);
  assert.equal(allowedHosts.has("not a url"), false);
  assert.equal(allowedOrigins.has("http://a.example:8790"), true);
});

test("LAN interface IP Host headers match the socket local address without env allowlist", () => {
  assert.equal(hostMatchesLocalAddress("172.19.16.172:8790", "172.19.16.172", 8790), true);
  assert.equal(hostMatchesLocalAddress("172.19.16.172:8790", "::ffff:172.19.16.172", 8790), true);
  assert.equal(hostMatchesLocalAddress("[fe80::1]:8790", "fe80::1", 8790), true);
  assert.equal(hostMatchesLocalAddress("172.19.16.172:8790", "172.19.16.141", 8790), false);
  assert.equal(hostMatchesLocalAddress("172.19.16.172:8791", "172.19.16.172", 8790), false);
  assert.equal(hostMatchesLocalAddress("evil.example:8790", "172.19.16.172", 8790), false);
  assert.equal(requestOriginMatchesHost("http://172.19.16.172:8790", "172.19.16.172:8790"), true);
  assert.equal(requestOriginMatchesHost("http://evil.example:8790", "172.19.16.172:8790"), false);
});
