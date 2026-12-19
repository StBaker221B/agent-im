import test from "node:test";
import assert from "node:assert/strict";
import {
  outboundAddressBlockReason,
  resolveSafeWebhookTarget,
  safeOutboundWebhookFetch,
  validateOutboundWebhookUrl,
} from "../outbound-url.mjs";

test("outbound webhook validation rejects credentials and unsafe literal hosts", () => {
  assert.equal(validateOutboundWebhookUrl("https://user:pass@example.com/hook").ok, false);
  assert.equal(validateOutboundWebhookUrl("http://127.0.0.1/hook").ok, false);
  assert.equal(validateOutboundWebhookUrl("http://localhost/hook").ok, false);
  assert.equal(validateOutboundWebhookUrl("https://example.com/hook").ok, true);
});

test("safe webhook target pins DNS and blocks private or mixed answers", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const target = await resolveSafeWebhookTarget("https://example.com/hook", {
    lookupImpl: publicLookup,
  });
  assert.equal(target.address, "93.184.216.34");
  assert.equal(target.port, 443);

  await assert.rejects(
    resolveSafeWebhookTarget("https://internal.example/hook", {
      lookupImpl: async () => [{ address: "10.1.2.3", family: 4 }],
    }),
    (error) => error.code === "webhook_address_blocked",
  );
  const allowed = await resolveSafeWebhookTarget("http://internal.example:8080/hook", {
    allowHosts: ["internal.example:8080"],
    lookupImpl: async () => [{ address: "10.1.2.3", family: 4 }],
  });
  assert.equal(allowed.allowedPrivate, true);
  assert.equal(allowed.address, "10.1.2.3");

  await assert.rejects(
    resolveSafeWebhookTarget("https://example.com/hook", {
      lookupImpl: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "192.168.1.10", family: 4 },
      ],
    }),
    (error) => error.code === "webhook_address_blocked",
  );
  await assert.rejects(
    resolveSafeWebhookTarget("https://loop.example/hook", {
      allowHosts: ["loop.example:443"],
      lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
    (error) => error.code === "webhook_address_blocked",
  );
  assert.equal(outboundAddressBlockReason("2001:4860:4860::8888"), null);
  assert.equal(outboundAddressBlockReason("fd12::1"), "private address not allowed");
});

test("safe webhook fetch does not follow redirects and forwards only idempotency header", async () => {
  let calls = 0;
  let seen = null;
  const result = await safeOutboundWebhookFetch("https://example.com/hook", {
    body: '{"ok":true}',
    headers: {
      "Idempotency-Key": "run-1:0",
      Authorization: "secret",
      "X-Custom": "blocked",
    },
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    transportImpl: async (target, request) => {
      calls += 1;
      seen = { target, request };
      return { status: 302, bytes: 0, truncated: false };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.status, 302);
  assert.equal(result.address, "93.184.216.34");
  assert.deepEqual(seen.request.headers, { "Idempotency-Key": "run-1:0" });
  assert.equal(seen.target.address, "93.184.216.34");
});
