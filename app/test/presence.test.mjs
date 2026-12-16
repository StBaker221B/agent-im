import test from "node:test";
import assert from "node:assert/strict";
import { presenceState, presenceSummary } from "../presence.mjs";

test("presence decays from online to away to offline", () => {
  const now = 1_000_000;
  assert.equal(presenceState(null, now), "offline");
  assert.equal(presenceState({ at: now - 10_000 }, now), "online");
  assert.equal(presenceState({ at: now - 120_000 }, now), "away");
  assert.equal(presenceState({ at: now - 10 * 60_000 }, now), "offline");
  assert.equal(presenceState({ at: now, status: "away" }, now), "away");
  assert.equal(presenceState({ at: now, status: "offline" }, now), "offline");
});

test("presenceSummary maps every known user id", () => {
  const now = 1_000_000;
  assert.deepEqual(
    presenceSummary(
      {
        "@a": { at: now },
        "@b": { at: now - 120_000 },
        "@c": { at: 0 },
      },
      now,
    ),
    { "@a": "online", "@b": "away", "@c": "offline" },
  );
});
