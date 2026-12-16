import test from "node:test";
import assert from "node:assert/strict";
import { diffHostStatus } from "../host-watch.mjs";

test("host status diff reports only offline/recovered transitions", () => {
  const previous = new Map([
    ["a", "online"],
    ["b", "offline"],
    ["c", "online"],
  ]);
  const { next, transitions } = diffHostStatus(previous, [
    { id: "a", status: "offline" },
    { id: "b", status: "online" },
    { id: "c", status: "online" },
    { id: "d", status: "online" },
  ]);
  assert.equal(next.get("a"), "offline");
  assert.deepEqual(
    transitions.map((t) => `${t.kind}:${t.host.id}`),
    ["offline:a", "recovered:b"],
  );
  assert.equal(transitions[0].from, "online");
  assert.equal(transitions[1].to, "online");
});

test("a revoked host is not reported as a recovery", () => {
  const previous = new Map([["a", "offline"]]);
  const { transitions } = diffHostStatus(previous, [{ id: "a", status: "revoked" }]);
  assert.deepEqual(transitions, []);
});
