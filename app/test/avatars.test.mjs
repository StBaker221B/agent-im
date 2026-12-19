import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AVATAR_MAX_BYTES,
  AvatarStore,
  detectAvatarContentType,
  normalizeAvatarContentType,
} from "../avatars.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([4, 0, 0, 0]),
  Buffer.from("WEBP", "ascii"),
]);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-avatars-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("avatar magic/type normalization accepts PNG, JPEG and WebP only", () => {
  assert.equal(normalizeAvatarContentType("image/jpg"), "image/jpeg");
  assert.equal(normalizeAvatarContentType("image/png; charset=binary"), "image/png");
  assert.equal(normalizeAvatarContentType("image/svg+xml"), null);
  assert.equal(detectAvatarContentType(PNG), "image/png");
  assert.equal(detectAvatarContentType(JPEG), "image/jpeg");
  assert.equal(detectAvatarContentType(WEBP), "image/webp");
  assert.equal(detectAvatarContentType(Buffer.from("not an image")), null);
});

test("avatar store persists, versions, replaces and removes a user image", (t) => {
  const dataDir = tempDir(t);
  const avatars = new AvatarStore({
    dataDir,
    now: () => Date.parse("2026-12-18T15:00:00Z"),
  });

  const first = avatars.put({
    userId: "usr_1",
    matrixId: "@alice:localhost",
    contentType: "image/png",
    bytes: PNG,
  });
  assert.match(first.avatarUrl, /^\/api\/avatars\/usr_1\?v=[0-9a-f]{16}$/);
  assert.equal(avatars.find("@alice:localhost")?.userId, "usr_1");
  assert.deepEqual(avatars.read("@alice:localhost")?.bytes, PNG);
  const firstFile = join(dataDir, "avatars", first.fileName);
  assert.equal(existsSync(firstFile), true);

  const second = avatars.put({
    userId: "usr_1",
    matrixId: "@alice:localhost",
    contentType: "image/jpeg",
    bytes: JPEG,
  });
  assert.equal(second.contentType, "image/jpeg");
  assert.notEqual(second.version, first.version);
  assert.equal(existsSync(firstFile), false);
  assert.deepEqual(avatars.read("usr_1")?.bytes, JPEG);

  assert.equal(avatars.remove("usr_1"), true);
  assert.equal(avatars.find("usr_1"), null);
  assert.equal(existsSync(join(dataDir, "avatars", second.fileName)), false);
  assert.equal(avatars.remove("usr_1"), false);
});

test("avatar store validates size, MIME and file integrity", (t) => {
  const avatars = new AvatarStore({ dataDir: tempDir(t) });
  assert.throws(
    () =>
      avatars.put({
        userId: "usr_big",
        contentType: "image/png",
        bytes: Buffer.concat([PNG, Buffer.alloc(AVATAR_MAX_BYTES)]),
      }),
    (err) => err.status === 413,
  );
  assert.throws(
    () =>
      avatars.put({
        userId: "usr_mismatch",
        contentType: "image/jpeg",
        bytes: PNG,
      }),
    (err) => err.status === 415,
  );
  assert.throws(
    () =>
      avatars.put({
        userId: "usr_empty",
        contentType: "image/png",
        bytes: Buffer.alloc(0),
      }),
    (err) => err.status === 400,
  );

  const saved = avatars.put({
    userId: "usr_tamper",
    contentType: "image/png",
    bytes: PNG,
  });
  writeFileSync(join(avatars.dir, saved.fileName), Buffer.from("tampered"));
  assert.equal(avatars.read("usr_tamper"), null);
});

test("corrupt avatar index is preserved before a new index is written", (t) => {
  const dataDir = tempDir(t);
  writeFileSync(join(dataDir, "avatars.json"), "{bad json", "utf8");
  const avatars = new AvatarStore({ dataDir });
  assert.equal(avatars.records.length, 0);
  assert.ok(readdirSync(dataDir).some((name) => name.startsWith("avatars.json.corrupt-")));
  avatars.put({ userId: "x", contentType: "image/png", bytes: PNG });
  const index = JSON.parse(readFileSync(avatars.path, "utf8"));
  assert.equal(index.records.length, 1);
  assert.ok(readdirSync(dataDir).some((name) => name.startsWith("avatars.json.corrupt-")));
});
