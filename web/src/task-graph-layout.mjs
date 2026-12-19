export const TASK_GRAPH_NODE_WIDTH = 196;
export const TASK_GRAPH_NODE_HEIGHT = 68;
export const TASK_GRAPH_GAP_X = 24;
export const TASK_GRAPH_GAP_Y = 78;
export const TASK_GRAPH_PADDING = 28;
export const TASK_GRAPH_MAX_ROW_WIDTH = 1600;
export const TASK_GRAPH_ROW_GAP = 40;

/**
 * Layered SVG topology layout for the task graph.
 * - Parent links place children below their parent (roots on top, multiple roots side by side).
 * - Root trees are packed into rows when a single row would become too wide (e.g. ~98 tasks),
 *   keeping the overview readable and the fit/zoom viewport usable.
 * - Parent cycles cannot loop forever or hide tasks: one edge is broken for layout while the
 *   original edge is still projected for the SVG/cycle warning.
 * - dependsOn edges are projected between visible nodes; missing/hidden deps are skipped here
 *   (the API graph warnings already report them).
 */
export function layoutTaskGraph(tasks = [], options = {}) {
  const opts = options ?? {};
  const nodeWidth = opts.nodeWidth ?? TASK_GRAPH_NODE_WIDTH;
  const nodeHeight = opts.nodeHeight ?? TASK_GRAPH_NODE_HEIGHT;
  const gapX = opts.gapX ?? TASK_GRAPH_GAP_X;
  const gapY = opts.gapY ?? TASK_GRAPH_GAP_Y;
  const padding = opts.padding ?? TASK_GRAPH_PADDING;
  const maxRowWidth = Math.max(nodeWidth + padding * 2, opts.maxRowWidth ?? TASK_GRAPH_MAX_ROW_WIDTH);
  const rowGap = opts.rowGap ?? TASK_GRAPH_ROW_GAP;

  const list = Array.isArray(tasks) ? tasks.filter((task) => task && task.id) : [];
  const byId = new Map();
  for (const task of list) {
    if (!byId.has(task.id)) byId.set(task.id, task);
  }
  const order = [...byId.keys()];
  const visibleIds = new Set(order);

  // Raw parent links (only to visible nodes).
  const rawParent = new Map();
  for (const id of order) {
    const task = byId.get(id);
    const parentId = task?.parentId ? String(task.parentId) : "";
    if (parentId && parentId !== id && visibleIds.has(parentId)) rawParent.set(id, parentId);
  }

  // Break parent cycles for layout only: keep a link when it does not close a loop.
  const layoutParent = new Map();
  for (const id of order) {
    const parentId = rawParent.get(id);
    if (!parentId) continue;
    let cursor = parentId;
    let cycle = false;
    const seen = new Set();
    while (cursor) {
      if (cursor === id) {
        cycle = true;
        break;
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      cursor = layoutParent.get(cursor);
    }
    if (!cycle) layoutParent.set(id, parentId);
  }

  const children = new Map(order.map((id) => [id, []]));
  const roots = [];
  for (const id of order) {
    const parentId = layoutParent.get(id);
    if (parentId) children.get(parentId).push(id);
    else roots.push(id);
  }

  const visited = new Set();
  const verticalStep = nodeHeight + gapY;

  function buildTree(rootId) {
    const local = new Map();
    let cursorX = 0;
    let maxDepth = 0;
    function place(id, depth) {
      if (visited.has(id)) return null;
      visited.add(id);
      const kids = (children.get(id) ?? []).filter((childId) => !visited.has(childId));
      let minX = null;
      let maxX = null;
      for (const childId of kids) {
        const childX = place(childId, depth + 1);
        if (childX == null) continue;
        if (minX == null) minX = childX;
        maxX = childX;
      }
      let x;
      if (minX == null) {
        x = cursorX;
        cursorX += nodeWidth + gapX;
      } else {
        x = (minX + maxX) / 2;
      }
      const y = depth * verticalStep;
      local.set(id, { x, y, depth });
      maxDepth = Math.max(maxDepth, depth);
      return x;
    }
    place(rootId, 0);
    const width = Math.max(cursorX > 0 ? cursorX - gapX : nodeWidth, nodeWidth);
    const height = maxDepth * verticalStep + nodeHeight;
    return { rootId, local, width, height };
  }

  const rootIds = [...roots, ...order.filter((id) => !roots.includes(id))];
  const trees = [];
  for (const rootId of rootIds) {
    if (visited.has(rootId)) continue;
    const tree = buildTree(rootId);
    if (tree.local.size > 0) trees.push(tree);
  }

  const rows = [];
  for (const tree of trees) {
    let row = rows[rows.length - 1];
    if (!row) {
      row = { trees: [], width: 0, height: 0 };
      rows.push(row);
    }
    const addWidth = row.trees.length > 0 ? gapX + tree.width : tree.width;
    if (row.trees.length > 0 && row.width + addWidth > maxRowWidth) {
      row = { trees: [tree], width: tree.width, height: tree.height };
      rows.push(row);
    } else {
      row.trees.push(tree);
      row.width += addWidth;
      row.height = Math.max(row.height, tree.height);
    }
  }

  const coords = new Map();
  let rowTop = padding;
  let maxRight = padding + nodeWidth;
  for (const row of rows) {
    let treeLeft = padding;
    for (const tree of row.trees) {
      for (const [id, point] of tree.local) {
        coords.set(id, {
          x: treeLeft + point.x,
          y: rowTop + point.y,
          depth: point.depth,
        });
      }
      maxRight = Math.max(maxRight, treeLeft + tree.width);
      treeLeft += tree.width + gapX;
    }
    rowTop += row.height + rowGap;
  }

  const nodes = order.map((id) => {
    const task = byId.get(id);
    const point = coords.get(id) ?? { x: padding, y: padding, depth: 0 };
    return {
      id,
      task,
      x: point.x,
      y: point.y,
      depth: point.depth,
      width: nodeWidth,
      height: nodeHeight,
    };
  });

  const edges = [];
  for (const id of order) {
    const parentId = rawParent.get(id);
    if (parentId) {
      edges.push({
        id: `parent:${parentId}->${id}`,
        from: parentId,
        to: id,
        kind: "parent",
      });
    }
    const deps = Array.isArray(byId.get(id)?.dependsOn) ? byId.get(id).dependsOn : [];
    for (const rawDep of deps) {
      const dep = String(rawDep ?? "").trim();
      if (!dep || dep === id || !visibleIds.has(dep)) continue;
      edges.push({
        id: `depends:${dep}->${id}`,
        from: dep,
        to: id,
        kind: "depends",
      });
    }
  }

  const contentWidth = Math.max(maxRight + padding, nodeWidth + padding * 2);
  const contentHeight = Math.max(rowTop - rowGap + padding, nodeHeight + padding * 2);
  return {
    nodes,
    edges,
    width: contentWidth,
    height: contentHeight,
    nodeWidth,
    nodeHeight,
  };
}

export function truncateGraphTitle(title, maxLength = 15) {
  const text = String(title ?? "").trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(1, maxLength - 1))}…`;
}
