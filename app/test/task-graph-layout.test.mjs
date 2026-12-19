import test from "node:test";
import assert from "node:assert/strict";
import { layoutTaskGraph, truncateGraphTitle } from "../../web/src/task-graph-layout.mjs";

test("layoutTaskGraph places roots on top and children below with parent/dependency edges", () => {
  const tasks = [
    { id: "root", title: "根任务", status: "active", parentId: null, dependsOn: [] },
    { id: "child", title: "子任务", status: "awaiting", parentId: "root", dependsOn: [] },
    { id: "grand", title: "孙任务", status: "pending", parentId: "child", dependsOn: [] },
    { id: "other", title: "另一根", status: "pending", parentId: null, dependsOn: ["root"] },
  ];
  const layout = layoutTaskGraph(tasks);
  const point = Object.fromEntries(layout.nodes.map((node) => [node.id, node]));
  assert.equal(point.root.depth, 0);
  assert.equal(point.child.depth, 1);
  assert.equal(point.grand.depth, 2);
  assert.equal(point.other.depth, 0);
  assert.equal(point.root.y, point.other.y);
  assert.ok(point.root.y < point.child.y && point.child.y < point.grand.y);
  assert.notEqual(point.root.x, point.other.x);
  assert.deepEqual(layout.edges.map((edge) => `${edge.kind}:${edge.from}->${edge.to}`).sort(), [
    "depends:root->other",
    "parent:child->grand",
    "parent:root->child",
  ]);
  assert.ok(layout.width > layout.nodeWidth);
  assert.ok(layout.height > layout.nodeHeight * 2);
  assert.equal(truncateGraphTitle("这是一个很长很长的任务标题需要被截断", 10), "这是一个很长很长的…");
});

test("layoutTaskGraph is cycle-safe and hides edges to filtered-out tasks", () => {
  const tasks = [
    { id: "a", title: "A", status: "pending", parentId: "b", dependsOn: ["b", "hidden"] },
    { id: "b", title: "B", status: "pending", parentId: "a", dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: "a", dependsOn: ["a"] },
  ];
  const layout = layoutTaskGraph(tasks, { nodeWidth: 180, nodeHeight: 60 });
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.filter((edge) => edge.kind === "parent").length, 3);
  assert.equal(layout.edges.filter((edge) => edge.kind === "depends").length, 2);
  for (const node of layout.nodes) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
    assert.ok(node.x >= 0 && node.y >= 0);
  }
  const uniquePositions = new Set(layout.nodes.map((node) => `${node.x}:${node.y}`));
  assert.equal(uniquePositions.size, 3);
});

test("layoutTaskGraph wraps many root trees into rows so ~98 tasks stay viewable", () => {
  const tasks = Array.from({ length: 40 }, (_, index) => ({
    id: `task-${index}`,
    title: `任务 ${index}`,
    status: "pending",
    parentId: null,
    dependsOn: index > 0 ? [`task-${index - 1}`] : [],
  }));
  const layout = layoutTaskGraph(tasks);
  const ys = new Set(layout.nodes.map((node) => node.y));
  assert.ok(ys.size > 1, "roots should wrap into multiple rows");
  assert.ok(layout.width <= 1700, `width ${layout.width} should stay near the row limit`);
  assert.ok(layout.height > 40 * 0 + 300);
  assert.equal(new Set(layout.nodes.map((node) => `${node.x}:${node.y}`)).size, 40);
  assert.equal(layout.edges.filter((edge) => edge.kind === "depends").length, 39);
});
