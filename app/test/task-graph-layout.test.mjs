import test from "node:test";
import assert from "node:assert/strict";
import {
  TASK_GRAPH_FIT_MIN_ZOOM,
  TASK_GRAPH_GAP_X,
  TASK_GRAPH_GAP_Y,
  TASK_GRAPH_ISOLATED_COLLAPSE_THRESHOLD,
  TASK_GRAPH_ISOLATED_GAP_X,
  TASK_GRAPH_ISOLATED_GAP_Y,
  TASK_GRAPH_MAX_ROW_WIDTH,
  TASK_GRAPH_MIN_ZOOM,
  TASK_GRAPH_NODE_HEIGHT,
  TASK_GRAPH_NODE_WIDTH,
  TASK_GRAPH_PADDING,
  isolatedTaskIds,
  layoutTaskGraph,
  shouldCollapseIsolatedTasks,
  taskGraphEdgePath,
  taskGraphLod,
  truncateGraphTitle,
} from "../../web/src/task-graph-layout.mjs";

function nodesById(layout) {
  return Object.fromEntries(layout.nodes.map((node) => [node.id, node]));
}

function assertNoOverlap(layout, label = "layout") {
  const nodes = layout.nodes;
  for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
      const a = nodes[leftIndex];
      const b = nodes[rightIndex];
      const overlap =
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      assert.equal(overlap, false, `${label}: ${a.id} overlaps ${b.id}`);
    }
  }
}

test("T-G1 dependsOn participates in ranking with parent edges (t1..t7 fixture)", () => {
  const tasks = [
    { id: "t1", title: "发布计划", status: "active", parentId: null, dependsOn: [] },
    { id: "t2", title: "前端拓扑图", status: "awaiting", parentId: "t1", dependsOn: [] },
    { id: "t3", title: "浏览器验收", status: "blocked", parentId: "t2", dependsOn: [] },
    { id: "t4", title: "后端接口", status: "done", parentId: "t1", dependsOn: [] },
    { id: "t5", title: "联调检查", status: "pending", parentId: null, dependsOn: ["t4"] },
    { id: "t6", title: "文档更新", status: "failed", parentId: null, dependsOn: ["t2"] },
    { id: "t7", title: "旧任务归档", status: "cancelled", parentId: null, dependsOn: [] },
  ];
  const layout = layoutTaskGraph(tasks);
  const point = nodesById(layout);
  assert.deepEqual(Object.fromEntries(layout.nodes.map((node) => [node.id, node.rank])), {
    t1: 0,
    t2: 1,
    t3: 2,
    t4: 1,
    t5: 2,
    t6: 2,
    t7: 0,
  });
  assert.ok(point.t5.y > point.t4.y);
  assert.ok(point.t6.y > point.t2.y);
  assert.ok(point.t2.y > point.t1.y);
  assert.ok(point.t3.y > point.t2.y);
  const edges = layout.edges.map((edge) => `${edge.kind}:${edge.from}->${edge.to}:${edge.route}`);
  assert.deepEqual(edges.sort(), [
    "depends:t2->t6:down",
    "depends:t4->t5:down",
    "parent:t1->t2:down",
    "parent:t1->t4:down",
    "parent:t2->t3:down",
  ]);
  assert.equal(layout.nodes.length, 7);
  assert.equal(layout.edges.length, 5);
  assert.equal(point.t2.x, point.t3.x);
  assertNoOverlap(layout, "T-G1");
  assert.equal(truncateGraphTitle("这是一个很长很长的任务标题需要被截断", 10), "这是一个很长很长的…");
});

test("T-G2 longest path uses parent and dependsOn together", () => {
  const layout = layoutTaskGraph([
    { id: "a", title: "A", status: "active", parentId: null, dependsOn: [] },
    { id: "b", title: "B", status: "active", parentId: "a", dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: "a", dependsOn: ["b"] },
  ]);
  const point = nodesById(layout);
  assert.equal(point.a.rank, 0);
  assert.equal(point.b.rank, 1);
  assert.equal(point.c.rank, 2);
  assert.ok(point.c.y > point.b.y);
  assert.equal(layout.edges.find((edge) => edge.kind === "depends").route, "down");
});

test("T-G3 cycles in dependsOn, mixed parent/dependsOn and self edges stay safe", () => {
  const cases = [
    {
      expectBack: true,
      tasks: [
        { id: "a", title: "A", status: "pending", parentId: null, dependsOn: ["b"] },
        { id: "b", title: "B", status: "pending", parentId: null, dependsOn: ["a"] },
      ],
    },
    {
      expectBack: true,
      tasks: [
        { id: "a", title: "A", status: "pending", parentId: "b", dependsOn: ["b"] },
        { id: "b", title: "B", status: "pending", parentId: "a", dependsOn: ["c"] },
        { id: "c", title: "C", status: "pending", parentId: null, dependsOn: ["a"] },
      ],
    },
    {
      expectBack: false,
      tasks: [
        { id: "a", title: "A", status: "pending", parentId: null, dependsOn: ["a"] },
        { id: "b", title: "B", status: "pending", parentId: "b", dependsOn: [] },
      ],
    },
  ];
  for (const { tasks, expectBack } of cases) {
    const layout = layoutTaskGraph(tasks);
    assert.equal(layout.nodes.length, tasks.length);
    if (expectBack) {
      assert.equal(
        layout.edges.some((edge) => edge.route === "back"),
        true,
      );
    }
    for (const node of layout.nodes) {
      assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
      assert.ok(node.rank >= 0);
    }
    const positions = new Set(layout.nodes.map((node) => `${node.x}:${node.y}`));
    assert.equal(positions.size, layout.nodes.length);
    assertNoOverlap(layout, "T-G3");
    assert.equal(
      layout.edges.some((edge) => edge.from === edge.to),
      false,
    );
  }
});

test("T-G4 disconnected components pack into multiple rows without overlap", () => {
  const tasks = [];
  for (let index = 0; index < 10; index += 1) {
    tasks.push({
      id: `p${index}`,
      title: `P${index}`,
      status: "active",
      parentId: null,
      dependsOn: [],
    });
    tasks.push({
      id: `c${index}`,
      title: `C${index}`,
      status: "pending",
      parentId: `p${index}`,
      dependsOn: [],
    });
  }
  const layout = layoutTaskGraph(tasks);
  const point = nodesById(layout);
  const parentYs = new Set(Array.from({ length: 10 }, (_, index) => point[`p${index}`].y));
  assert.ok(parentYs.size > 1, "components should wrap into multiple rows");
  assert.ok(layout.width <= TASK_GRAPH_MAX_ROW_WIDTH + 2 * TASK_GRAPH_PADDING);
  assertNoOverlap(layout, "T-G4");
  assert.equal(point.p0.x, point.c0.x);
});

test("T-G5 isolated nodes form a compact grid after components", () => {
  const tasks = [
    { id: "p", title: "P", status: "active", parentId: null, dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: "p", dependsOn: [] },
  ];
  for (let index = 0; index < 40; index += 1) {
    tasks.push({
      id: `iso-${index}`,
      title: `Iso ${index}`,
      status: "pending",
      parentId: null,
      dependsOn: [],
    });
  }
  assert.equal(isolatedTaskIds(tasks).length, 40);
  const layout = layoutTaskGraph(tasks);
  const isolated = layout.nodes.filter((node) => node.id.startsWith("iso-"));
  const xs = [...new Set(isolated.map((node) => node.x))].sort((a, b) => a - b);
  const ys = [...new Set(isolated.map((node) => node.y))].sort((a, b) => a - b);
  assert.equal(xs.length, 7);
  assert.equal(ys.length, 6);
  for (let index = 1; index < xs.length; index += 1) {
    assert.equal(xs[index] - xs[index - 1], TASK_GRAPH_NODE_WIDTH + TASK_GRAPH_ISOLATED_GAP_X);
  }
  for (let index = 1; index < ys.length; index += 1) {
    assert.equal(ys[index] - ys[index - 1], TASK_GRAPH_NODE_HEIGHT + TASK_GRAPH_ISOLATED_GAP_Y);
  }
  const point = nodesById(layout);
  const isolatedMinX = Math.min(...isolated.map((node) => node.x));
  const isolatedMinY = Math.min(...isolated.map((node) => node.y));
  assert.ok(
    isolatedMinY > Math.max(point.p.y, point.c.y) || isolatedMinX > Math.max(point.p.x, point.c.x),
    "isolated block should be after the component or to its right",
  );
  assertNoOverlap(layout, "T-G5");
});

test("T-G6 wide layers fold into bands within maxRowWidth", () => {
  const tasks = [{ id: "p", title: "P", status: "active", parentId: null, dependsOn: [] }];
  for (let index = 0; index < 30; index += 1) {
    tasks.push({
      id: `c${index}`,
      title: `C${index}`,
      status: "pending",
      parentId: "p",
      dependsOn: [],
    });
  }
  const layout = layoutTaskGraph(tasks);
  const point = nodesById(layout);
  const children = layout.nodes.filter((node) => node.id.startsWith("c"));
  const byY = new Map();
  for (const child of children) {
    const key = child.y.toFixed(3);
    if (!byY.has(key)) byY.set(key, []);
    byY.get(key).push(child);
  }
  const bandSizes = [...byY.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, nodes]) => nodes.length);
  assert.deepEqual(bandSizes, [7, 7, 7, 7, 2]);
  for (const child of children) {
    assert.ok(child.x >= TASK_GRAPH_PADDING);
    assert.ok(child.x <= TASK_GRAPH_PADDING + TASK_GRAPH_MAX_ROW_WIDTH);
  }
  assert.ok(layout.width <= TASK_GRAPH_MAX_ROW_WIDTH + 2 * TASK_GRAPH_PADDING);
  assert.ok(point.p.y < Math.min(...children.map((node) => node.y)));
  assert.equal(
    layout.edges.every((edge) => edge.kind === "parent" && edge.route === "down"),
    true,
  );
  assertNoOverlap(layout, "T-G6");
});

test("T-G7 dependsOn chain ranks increase strictly in one column", () => {
  const tasks = Array.from({ length: 20 }, (_, index) => ({
    id: `n${index}`,
    title: `N${index}`,
    status: "pending",
    parentId: null,
    dependsOn: index > 0 ? [`n${index - 1}`] : [],
  }));
  const layout = layoutTaskGraph(tasks);
  const point = nodesById(layout);
  for (let index = 0; index < 20; index += 1) {
    assert.equal(point[`n${index}`].rank, index);
    assert.equal(point[`n${index}`].x, point.n0.x);
    if (index > 0) assert.ok(point[`n${index}`].y > point[`n${index - 1}`].y);
  }
  assert.equal(
    layout.edges.some((edge) => edge.route === "back"),
    false,
  );
  assert.equal(layout.edges.length, 19);
});

test("T-G8 hidden, duplicate and self dependencies are ignored for edges/ranking", () => {
  const tasks = [
    {
      id: "a",
      title: "A",
      status: "pending",
      parentId: "hidden-parent",
      dependsOn: ["hidden", "a", "b", "b"],
    },
    { id: "b", title: "B", status: "pending", parentId: null, dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: "a", dependsOn: [] },
    { id: "d", title: "D", status: "pending", parentId: null, dependsOn: ["hidden"] },
  ];
  const layout = layoutTaskGraph(tasks);
  assert.equal(layout.nodes.length, 4);
  assert.deepEqual(layout.edges.map((edge) => `${edge.kind}:${edge.from}->${edge.to}`).sort(), [
    "depends:b->a",
    "parent:a->c",
  ]);
  assert.deepEqual(isolatedTaskIds(tasks), ["d"]);
  const point = nodesById(layout);
  assert.equal(point.b.rank, 0);
  assert.equal(point.a.rank, 1);
  assert.equal(point.c.rank, 2);
  assert.equal(point.d.rank, 0);
  assertNoOverlap(layout, "T-G8");
});

test("T-G9 layout is deterministic", () => {
  const tasks = [
    { id: "a", title: "A", status: "active", parentId: null, dependsOn: [] },
    { id: "b", title: "B", status: "pending", parentId: "a", dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: null, dependsOn: ["a"] },
    { id: "d", title: "D", status: "done", parentId: null, dependsOn: [] },
  ];
  const first = layoutTaskGraph(tasks);
  const second = layoutTaskGraph(tasks);
  assert.deepEqual(first, second);
  assert.equal(first.nodes.length, tasks.length);
  assert.equal(new Set(first.nodes.map((node) => `${node.x}:${node.y}`)).size, tasks.length);
});

test("T-G10 compatibility: empty/single layout, parent depth and title truncation", () => {
  const empty = layoutTaskGraph([]);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.edges, []);
  assert.equal(empty.width, TASK_GRAPH_NODE_WIDTH + 2 * TASK_GRAPH_PADDING);
  assert.equal(empty.height, TASK_GRAPH_NODE_HEIGHT + 2 * TASK_GRAPH_PADDING);

  const single = layoutTaskGraph([
    { id: "root", title: "根任务", status: "active", parentId: null, dependsOn: [] },
  ]);
  assert.equal(single.width, TASK_GRAPH_NODE_WIDTH + 2 * TASK_GRAPH_PADDING);
  assert.equal(single.height, TASK_GRAPH_NODE_HEIGHT + 2 * TASK_GRAPH_PADDING);
  assert.equal(single.nodes[0].depth, 0);
  assert.equal(single.nodes[0].rank, 0);
  assert.equal(single.nodeWidth, TASK_GRAPH_NODE_WIDTH);
  assert.equal(single.nodeHeight, TASK_GRAPH_NODE_HEIGHT);

  const depthLayout = layoutTaskGraph([
    { id: "root", title: "根", status: "active", parentId: null, dependsOn: [] },
    { id: "child", title: "子", status: "active", parentId: "root", dependsOn: [] },
    { id: "grand", title: "孙", status: "active", parentId: "child", dependsOn: [] },
  ]);
  const point = nodesById(depthLayout);
  assert.equal(point.root.depth, 0);
  assert.equal(point.child.depth, 1);
  assert.equal(point.grand.depth, 2);
  assert.equal(truncateGraphTitle("短标题"), "短标题");
  assert.equal(truncateGraphTitle("这是一个很长很长的任务标题需要被截断", 10), "这是一个很长很长的…");
});

test("T-G11 isolated collapse decision uses degree 0 and threshold 8", () => {
  assert.equal(TASK_GRAPH_ISOLATED_COLLAPSE_THRESHOLD, 8);
  const tasks = [
    { id: "p", title: "P", status: "active", parentId: null, dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: "p", dependsOn: [] },
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `i${index}`,
      title: `I${index}`,
      status: "pending",
      parentId: null,
      dependsOn: [],
    })),
  ];
  assert.deepEqual(isolatedTaskIds(tasks), ["i0", "i1", "i2", "i3", "i4", "i5", "i6", "i7"]);
  assert.equal(shouldCollapseIsolatedTasks(8), true);
  assert.equal(shouldCollapseIsolatedTasks(7), false);
  assert.equal(shouldCollapseIsolatedTasks(0), false);
  assert.equal(shouldCollapseIsolatedTasks(9, false), false);
  assert.equal(shouldCollapseIsolatedTasks(2, true), true);
});

test("T-G12 collapsed layout excludes isolated nodes and expansion matches full layout", () => {
  const tasks = [
    { id: "p", title: "P", status: "active", parentId: null, dependsOn: [] },
    { id: "c", title: "C", status: "pending", parentId: "p", dependsOn: [] },
    ...Array.from({ length: 9 }, (_, index) => ({
      id: `i${index}`,
      title: `I${index}`,
      status: "pending",
      parentId: null,
      dependsOn: [],
    })),
  ];
  const isolated = isolatedTaskIds(tasks);
  assert.equal(isolated.length, 9);
  const collapsed = layoutTaskGraph(tasks.filter((task) => !isolated.includes(task.id)));
  assert.deepEqual(
    collapsed.nodes.map((node) => node.id),
    ["p", "c"],
  );
  assert.equal(
    collapsed.nodes.some((node) => isolated.includes(node.id)),
    false,
  );
  assert.ok(collapsed.width < layoutTaskGraph(tasks).width);
  const expanded = layoutTaskGraph(tasks);
  assert.deepEqual(expanded, layoutTaskGraph(tasks));
  assert.equal(expanded.nodes.length, tasks.length);
  assert.equal(expanded.edges.length, 1);
  assert.ok(collapsed.height < expanded.height);
});

test("T-G13 all-isolated graph has empty collapsed layout and compact expanded grid", () => {
  const tasks = Array.from({ length: 9 }, (_, index) => ({
    id: `only-${index}`,
    title: `Only ${index}`,
    status: "pending",
    parentId: null,
    dependsOn: [],
  }));
  assert.equal(isolatedTaskIds(tasks).length, 9);
  assert.equal(shouldCollapseIsolatedTasks(9), true);
  const empty = layoutTaskGraph([]);
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.edges.length, 0);
  const expanded = layoutTaskGraph(tasks);
  assert.equal(expanded.nodes.length, 9);
  assert.equal(expanded.edges.length, 0);
  assert.equal(new Set(expanded.nodes.map((node) => node.x)).size, 7);
  assert.equal(new Set(expanded.nodes.map((node) => node.y)).size, 2);
  assertNoOverlap(expanded, "T-G13");
});

test("T-G14 fit min zoom is 0.35 while wheel/button min zoom is 0.2 and LOD follows scale", () => {
  assert.equal(TASK_GRAPH_FIT_MIN_ZOOM, 0.35);
  assert.equal(TASK_GRAPH_MIN_ZOOM, 0.2);
  assert.equal(taskGraphLod(1), "near");
  assert.equal(taskGraphLod(0.75), "near");
  assert.equal(taskGraphLod(0.749), "mid");
  assert.equal(taskGraphLod(0.45), "mid");
  assert.equal(taskGraphLod(0.449), "far");
  assert.equal(taskGraphLod(0.2), "far");
});

test("edge paths distinguish down/same/back routes and wide-span curves", () => {
  const layout = layoutTaskGraph([
    { id: "a", title: "A", status: "active", parentId: null, dependsOn: [] },
    { id: "b", title: "B", status: "active", parentId: "a", dependsOn: [] },
    { id: "c", title: "C", status: "active", parentId: "b", dependsOn: [] },
    { id: "d", title: "D", status: "active", parentId: "a", dependsOn: ["c"] },
    { id: "e", title: "E", status: "active", parentId: "d", dependsOn: [] },
  ]);
  const point = nodesById(layout);
  const down = taskGraphEdgePath(point.a, point.c, { route: "down" }, layout.nodeWidth, layout.nodeHeight);
  const spanOne = taskGraphEdgePath(point.a, point.b, { route: "down" }, layout.nodeWidth, layout.nodeHeight);
  assert.notEqual(down, spanOne);
  assert.match(down, /^M .* C .* .*$/);
  assert.ok(layout.edges.every((edge) => edge.route === "down"));
  const same = taskGraphEdgePath(
    { x: 0, y: 0, rank: 1 },
    { x: 300, y: 0, rank: 1 },
    { route: "same" },
    layout.nodeWidth,
    layout.nodeHeight,
  );
  assert.match(same, /^M /);
  const back = taskGraphEdgePath(
    { x: 0, y: 200, rank: 2 },
    { x: 100, y: 0, rank: 0 },
    { route: "back" },
    layout.nodeWidth,
    layout.nodeHeight,
  );
  assert.match(back, /^M /);
  assert.ok(back.includes(String(100 + layout.nodeWidth + 28)));
  assert.equal(TASK_GRAPH_GAP_X, 24);
  assert.equal(TASK_GRAPH_GAP_Y, 56);
});
