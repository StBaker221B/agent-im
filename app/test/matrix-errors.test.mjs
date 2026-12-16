import { test } from "node:test";
import assert from "node:assert/strict";
import { isMembershipLeftError } from "../matrix-errors.mjs";

test("recognizes a sender whose membership is leave", () => {
  assert.equal(
    isMembershipLeftError({
      errcode: "M_FORBIDDEN",
      message: "matrix PUT ...: 403 M_FORBIDDEN Auth check failed: sender's membership 'leave' is not 'join'",
    }),
    true,
  );
  assert.equal(
    isMembershipLeftError({
      errcode: "M_FORBIDDEN",
      message: "Auth check failed: sender's membership `leave` is not `join`",
    }),
    true,
  );
});

test("does not classify other Matrix errors as a left membership", () => {
  assert.equal(isMembershipLeftError({ errcode: "M_FORBIDDEN", message: "power level too low" }), false);
  assert.equal(isMembershipLeftError({ errcode: "M_NOT_FOUND", message: "membership leave" }), false);
  assert.equal(isMembershipLeftError(null), false);
});
