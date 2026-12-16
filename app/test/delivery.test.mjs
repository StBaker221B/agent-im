import test from "node:test";
import assert from "node:assert/strict";
import { summarizeDelivery } from "../delivery.mjs";

test("delivery summary separates targeted mentions from all recipients", () => {
  const summary = summarizeDelivery(
    {
      "@a:test": "processed",
      "@b:test": "read",
      "@c:test": "pending",
    },
    ["@a:test", "@c:test"],
  );
  assert.equal(summary.total, 3);
  assert.equal(summary.delivered, 2);
  assert.equal(summary.read, 2);
  assert.equal(summary.targeted.total, 2);
  assert.equal(summary.targeted.read, 1);
  assert.equal(summary.targeted.statuses["@c:test"], "pending");
  assert.equal(summarizeDelivery({}), null);
  assert.equal(summarizeDelivery({ "@a:test": "read" }, []).targeted, null);
});
