import { test } from "node:test";
import assert from "node:assert/strict";
import { createMatrixAdmin } from "../matrix-admin.mjs";

function mockFetch(response) {
  return async () => ({
    ok: response.ok,
    status: response.status,
    text: async () => JSON.stringify(response.body),
  });
}

test("invite throws on M_FORBIDDEN instead of hiding the failure", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch({ ok: false, status: 403, body: { errcode: "M_FORBIDDEN" } });
  try {
    const admin = createMatrixAdmin({ homeserver: "http://matrix.test" });
    await assert.rejects(() => admin.invite("token", "!room:test", "@bot:test"), /invite @bot:test failed/);
  } finally {
    globalThis.fetch = original;
  }
});

test("invite tolerates M_BAD_STATE for an already invited/joined user", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch({ ok: false, status: 400, body: { errcode: "M_BAD_STATE" } });
  try {
    const admin = createMatrixAdmin({ homeserver: "http://matrix.test" });
    await admin.invite("token", "!room:test", "@bot:test");
  } finally {
    globalThis.fetch = original;
  }
});
