import test from "node:test";
import assert from "node:assert/strict";
import { uploadHint, uploadLimitLabel } from "../../web/src/upload-meta.mjs";

test("composer upload hint follows the configured bootstrap upload.maxMb", () => {
  assert.equal(uploadLimitLabel(25), "25MB");
  assert.equal(uploadLimitLabel(1), "1MB");
  assert.equal(uploadLimitLabel(1.5), "1.5MB");
  assert.equal(uploadLimitLabel(undefined), "25MB");
  assert.match(uploadHint(25), /附件 ≤25MB$/);
  assert.match(uploadHint(120), /附件 ≤120MB$/);
  assert.doesNotMatch(uploadHint(25), /8MB/);
});
