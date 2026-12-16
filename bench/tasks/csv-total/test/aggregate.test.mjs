import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv, totalAmount } from "../src/aggregate.mjs";

test("parses a header plus data rows", () => {
  assert.deepEqual(parseCsv("name,amount\na,1\nb,2\n"), [
    ["name", "amount"],
    ["a", "1"],
    ["b", "2"],
  ]);
});

test("totals every data row", () => {
  assert.equal(totalAmount("name,amount\na,10\nb,20\nc,30\n"), 60);
});

test("handles CRLF and blank lines", () => {
  assert.equal(totalAmount("name,amount\r\na,1\r\n\r\nb,2\r\n"), 3);
});
