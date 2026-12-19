export const TASK_GRAPH_NODE_WIDTH = 196;
export const TASK_GRAPH_NODE_HEIGHT = 68;
export const TASK_GRAPH_GAP_X = 24;
export const TASK_GRAPH_GAP_Y = 56;
export const TASK_GRAPH_PADDING = 28;
export const TASK_GRAPH_MAX_ROW_WIDTH = 1600;
export const TASK_GRAPH_ROW_GAP = 36;
export const TASK_GRAPH_BAND_GAP = 20;
export const TASK_GRAPH_ISOLATED_GAP_X = 12;
export const TASK_GRAPH_ISOLATED_GAP_Y = 12;
export const TASK_GRAPH_ISOLATED_COLLAPSE_THRESHOLD = 8;
export const TASK_GRAPH_MIN_ZOOM = 0.2;
export const TASK_GRAPH_MAX_ZOOM = 3;
export const TASK_GRAPH_FIT_MIN_ZOOM = 0.35;
export const TASK_GRAPH_FIT_MAX_ZOOM = 1.05;
export const TASK_GRAPH_LOD_NEAR = 0.75;
export const TASK_GRAPH_LOD_MID = 0.45;

const MARKER_OFFSET = 28;

export function taskGraphLod(scale) {
  const value = Number(scale) || 0;
  if (value >= TASK_GRAPH_LOD_NEAR) return "near";
  if (value >= TASK_GRAPH_LOD_MID) return "mid";
  return "far";
}

export function shouldCollapseIsolatedTasks(isolatedCount, override = null) {
  const count = Math.max(0, Number(isolatedCount) || 0);
  if (count === 0) return false;
  if (override === true || override === false) return override;
  return count >= TASK_GRAPH_ISOLATED_COLLAPSE_THRESHOLD;
}

function visibleTaskList(tasks = []) {
  const list = Array.isArray(tasks) ? tasks.filter((task) => task && task.id) : [];
  const byId = new Map();
  for (const task of list) {
    if (!byId.has(task.id)) byId.set(task.id, task);
  }
  return { list, byId, order: [...byId.keys()], visibleIds: new Set(byId.keys()) };
}

/**
 * IDs of visible tasks that have no parent/depends relationship to another
 * visible task (degree 0). Hidden dependency endpoints do not count.
 */
export function isolatedTaskIds(tasks = []) {
  const { byId, order, visibleIds } = visibleTaskList(tasks);
  const touched = new Set();
  for (const id of order) {
    const task = byId.get(id);
    const parentId = task?.parentId ? String(task.parentId) : "";
    if (parentId && parentId !== id && visibleIds.has(parentId)) {
      touched.add(id);
      touched.add(parentId);
    }
    const deps = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
    for (const rawDep of deps) {
      const dep = String(rawDep ?? "").trim();
      if (!dep || dep === id || !visibleIds.has(dep)) continue;
      touched.add(id);
      touched.add(dep);
    }
  }
  return order.filter((id) => !touched.has(id));
}

/**
 * Layered SVG topology layout for the task graph.
 *
 * - Parent (parentId) and dependency (dependsOn) edges are merged into one
 *   directed graph; DFS (parent edges before dependency edges, input order)
 *   removes back edges from ranking while keeping them for rendering.
 * - rank = longest path from a root; y follows rank, x aligns children to
 *   predecessor centers and pushes conflicts right.
 * - Connected components are packed greedily into rows; isolated nodes are
 *   packed last as a compact grid.
 * - Wide layers fold into bands so a component stays within maxRowWidth.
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
  const bandGap = opts.bandGap ?? TASK_GRAPH_BAND_GAP;
  const isolatedGapX = opts.isolatedGapX ?? TASK_GRAPH_ISOLATED_GAP_X;
  const isolatedGapY = opts.isolatedGapY ?? TASK_GRAPH_ISOLATED_GAP_Y;

  const { byId, order, visibleIds } = visibleTaskList(tasks);
  const orderIndex = new Map(order.map((id, index) => [id, index]));

  // Raw parent links (only to visible nodes, no self loops).
  const rawParent = new Map();
  for (const id of order) {
    const task = byId.get(id);
    const parentId = task?.parentId ? String(task.parentId) : "";
    if (parentId && parentId !== id && visibleIds.has(parentId)) rawParent.set(id, parentId);
  }

  // Build the merged directed edge set: parent first, then dependsOn.
  const edgeList = [];
  const edgeIdSet = new Set();
  const addEdge = (from, to, kind) => {
    const edgeId = `${kind}:${from}->${to}`;
    if (edgeIdSet.has(edgeId)) return;
    edgeIdSet.add(edgeId);
    edgeList.push({ id: edgeId, from, to, kind });
  };
  for (const id of order) {
    const parentId = rawParent.get(id);
    if (parentId) addEdge(parentId, id, "parent");
    const deps = Array.isArray(byId.get(id)?.dependsOn) ? byId.get(id).dependsOn : [];
    for (const rawDep of deps) {
      const dep = String(rawDep ?? "").trim();
      if (!dep || dep === id || !visibleIds.has(dep)) continue;
      addEdge(dep, id, "depends");
    }
  }

  // Outgoing adjacency in deterministic order: parent edges before depends edges.
  const parentOut = new Map(order.map((id) => [id, []]));
  for (const id of order) {
    const parentId = rawParent.get(id);
    if (parentId) parentOut.get(parentId).push(id);
  }
  const dependsOut = new Map(order.map((id) => [id, []]));
  for (const id of order) {
    const deps = Array.isArray(byId.get(id)?.dependsOn) ? byId.get(id).dependsOn : [];
    const seenDeps = new Set();
    for (const rawDep of deps) {
      const dep = String(rawDep ?? "").trim();
      if (!dep || dep === id || !visibleIds.has(dep) || seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      dependsOut.get(dep).push(id);
    }
  }

  // Break cycles with DFS; edges back to the active stack are excluded from ranking.
  const state = new Map();
  const stack = new Set();
  const backEdges = new Set();
  const visit = (from, to, kind) => {
    const edgeId = `${kind}:${from}->${to}`;
    if (state.get(to) === 1) {
      backEdges.add(edgeId);
      return;
    }
    if (!state.has(to)) dfs(to);
  };
  const dfs = (id) => {
    state.set(id, 1);
    stack.add(id);
    for (const child of parentOut.get(id) ?? []) visit(id, child, "parent");
    for (const dependent of dependsOut.get(id) ?? []) visit(id, dependent, "depends");
    stack.delete(id);
    state.set(id, 2);
  };
  for (const id of order) {
    if (!state.has(id)) dfs(id);
  }

  // Longest-path ranks on the acyclic edge set.
  const indegree = new Map(order.map((id) => [id, 0]));
  const dagOut = new Map(order.map((id) => [id, []]));
  for (const edge of edgeList) {
    if (backEdges.has(edge.id)) continue;
    dagOut.get(edge.from).push(edge.to);
    indegree.set(edge.to, indegree.get(edge.to) + 1);
  }
  const rank = new Map(order.map((id) => [id, 0]));
  const queue = order.filter((id) => indegree.get(id) === 0);
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index];
    for (const to of dagOut.get(id)) {
      rank.set(to, Math.max(rank.get(to), rank.get(id) + 1));
      const remaining = indegree.get(to) - 1;
      indegree.set(to, remaining);
      if (remaining === 0) queue.push(to);
    }
  }

  // Depth stays parent-chain depth (cycle broken at the first repeated parent).
  const depth = new Map();
  for (const id of order) {
    if (depth.has(id)) continue;
    const path = [];
    const seen = new Set();
    let cursor = id;
    while (cursor && !depth.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      path.push(cursor);
      cursor = rawParent.get(cursor) ?? null;
    }
    let base = cursor && depth.has(cursor) ? depth.get(cursor) : -1;
    for (let index = path.length - 1; index >= 0; index -= 1) {
      base += 1;
      depth.set(path[index], base);
    }
  }

  // Undirected connectivity for components/isolation.
  const undirected = new Map(order.map((id) => [id, new Set()]));
  for (const edge of edgeList) {
    if (!undirected.has(edge.from) || !undirected.has(edge.to)) continue;
    undirected.get(edge.from).add(edge.to);
    undirected.get(edge.to).add(edge.from);
  }
  const isolated = order.filter((id) => undirected.get(id).size === 0);

  const components = [];
  const componentSeen = new Set();
  for (const id of order) {
    if (componentSeen.has(id) || undirected.get(id).size === 0) continue;
    const members = [];
    const queueIds = [id];
    componentSeen.add(id);
    for (let index = 0; index < queueIds.length; index += 1) {
      const current = queueIds[index];
      members.push(current);
      for (const neighbor of undirected.get(current) ?? []) {
        if (componentSeen.has(neighbor)) continue;
        componentSeen.add(neighbor);
        queueIds.push(neighbor);
      }
    }
    members.sort((a, b) => orderIndex.get(a) - orderIndex.get(b));
    components.push({ ids: members, firstIndex: orderIndex.get(members[0]) });
  }
  components.sort((a, b) => a.firstIndex - b.firstIndex);

  const incoming = new Map(order.map((id) => [id, []]));
  for (const edge of edgeList) {
    if (backEdges.has(edge.id)) continue;
    if ((rank.get(edge.to) ?? 0) <= (rank.get(edge.from) ?? 0)) continue;
    if (!incoming.get(edge.to).includes(edge.from)) incoming.get(edge.to).push(edge.from);
  }

  const perRow = Math.max(1, Math.floor((maxRowWidth + gapX) / Math.max(nodeWidth + gapX, 1)));

  const placedComponents = [];
  for (const component of components) {
    const ids = component.ids;
    const ranks = [...new Set(ids.map((id) => rank.get(id) ?? 0))].sort((a, b) => a - b);
    const layers = new Map(ranks.map((value) => [value, ids.filter((id) => (rank.get(id) ?? 0) === value)]));

    // Two barycenter passes (top-down then bottom-up), stable on ties.
    const positions = () => {
      const map = new Map();
      for (const layerIds of layers.values()) {
        layerIds.forEach((id, index) => map.set(id, index));
      }
      return map;
    };
    let pos = positions();
    for (let index = 1; index < ranks.length; index += 1) {
      const layerRank = ranks[index];
      const previousRank = ranks[index - 1];
      const layerIds = layers.get(layerRank);
      const currentIndex = new Map(layerIds.map((id, position) => [id, position]));
      const scored = layerIds.map((id) => {
        const neighbors = [...(undirected.get(id) ?? [])].filter(
          (neighbor) => (rank.get(neighbor) ?? 0) === previousRank,
        );
        const score = neighbors.length
          ? neighbors.reduce((sum, neighbor) => sum + (pos.get(neighbor) ?? 0), 0) / neighbors.length
          : currentIndex.get(id);
        return { id, score, index: currentIndex.get(id) };
      });
      scored.sort((a, b) => a.score - b.score || a.index - b.index);
      layers.set(
        layerRank,
        scored.map((entry) => entry.id),
      );
      pos = positions();
    }
    for (let index = ranks.length - 2; index >= 0; index -= 1) {
      const layerRank = ranks[index];
      const nextRank = ranks[index + 1];
      const layerIds = layers.get(layerRank);
      const currentIndex = new Map(layerIds.map((id, position) => [id, position]));
      const scored = layerIds.map((id) => {
        const neighbors = [...(undirected.get(id) ?? [])].filter(
          (neighbor) => (rank.get(neighbor) ?? 0) === nextRank,
        );
        const score = neighbors.length
          ? neighbors.reduce((sum, neighbor) => sum + (pos.get(neighbor) ?? 0), 0) / neighbors.length
          : currentIndex.get(id);
        return { id, score, index: currentIndex.get(id) };
      });
      scored.sort((a, b) => a.score - b.score || a.index - b.index);
      layers.set(
        layerRank,
        scored.map((entry) => entry.id),
      );
      pos = positions();
    }

    const local = new Map();
    const placeBand = (bandIds, layerRank) => {
      const result = new Map();
      let cursor = 0;
      for (const id of bandIds) {
        const predecessors = incoming
          .get(id)
          .filter((pred) => local.has(pred) && (rank.get(pred) ?? 0) < layerRank);
        let desired = cursor;
        if (predecessors.length) {
          const centers = predecessors
            .map((pred) => local.get(pred))
            .filter(Boolean)
            .map((point) => point.x + nodeWidth / 2);
          if (centers.length) {
            desired = centers.reduce((sum, value) => sum + value, 0) / centers.length - nodeWidth / 2;
          }
        }
        const x = Math.max(desired, cursor);
        result.set(id, x);
        cursor = x + nodeWidth + gapX;
      }
      return result;
    };
    let baseY = 0;
    for (let layerIndex = 0; layerIndex < ranks.length; layerIndex += 1) {
      const layerRank = ranks[layerIndex];
      const layerIds = layers.get(layerRank) ?? [];
      const chunks = [];
      if (layerIds.length > perRow) {
        for (let start = 0; start < layerIds.length; start += perRow) {
          chunks.push(layerIds.slice(start, start + perRow));
        }
      } else {
        chunks.push(layerIds.slice());
      }
      let bandY = baseY;
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const bandIds = chunks[chunkIndex];
        let bandX = placeBand(bandIds, layerRank);
        const bandWidth = Math.max(0, ...[...bandX.values()].map((x) => x + nodeWidth));
        if (bandWidth > maxRowWidth) {
          bandX = new Map(bandIds.map((id, index) => [id, index * (nodeWidth + gapX)]));
        }
        for (const [id, x] of bandX) {
          local.set(id, { x, y: bandY });
        }
        bandY += nodeHeight + (chunkIndex < chunks.length - 1 ? bandGap : 0);
      }
      baseY = bandY + gapY;
    }
    const width = Math.max(nodeWidth, ...[...local.values()].map((point) => point.x + nodeWidth));
    const height = Math.max(nodeHeight, ...[...local.values()].map((point) => point.y + nodeHeight));
    placedComponents.push({ ids, local, width, height });
  }

  // Isolated nodes are packed as a compact grid, as the final component.
  if (isolated.length) {
    const cols = Math.max(
      1,
      Math.floor((maxRowWidth - nodeWidth + isolatedGapX) / Math.max(nodeWidth + isolatedGapX, 1)) + 1,
    );
    const local = new Map();
    isolated.forEach((id, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      local.set(id, {
        x: col * (nodeWidth + isolatedGapX),
        y: row * (nodeHeight + isolatedGapY),
      });
    });
    const colsUsed = Math.min(isolated.length, cols);
    const isolatedRows = Math.ceil(isolated.length / cols);
    placedComponents.push({
      ids: isolated,
      local,
      width: colsUsed * nodeWidth + (colsUsed - 1) * isolatedGapX,
      height: isolatedRows * nodeHeight + (isolatedRows - 1) * isolatedGapY,
    });
  }

  // Pack components into rows.
  const rows = [];
  for (const component of placedComponents) {
    let row = rows[rows.length - 1];
    if (!row) {
      rows.push({ components: [component], width: component.width, height: component.height });
      continue;
    }
    const addWidth = gapX + component.width;
    if (row.components.length > 0 && row.width + addWidth > maxRowWidth) {
      rows.push({ components: [component], width: component.width, height: component.height });
    } else {
      row.components.push(component);
      row.width += addWidth;
      row.height = Math.max(row.height, component.height);
    }
  }

  const coords = new Map();
  let rowTop = padding;
  let maxRight = padding + nodeWidth;
  for (const row of rows) {
    let componentLeft = padding;
    for (const component of row.components) {
      for (const [id, point] of component.local) {
        coords.set(id, { x: componentLeft + point.x, y: rowTop + point.y });
      }
      maxRight = Math.max(maxRight, componentLeft + component.width);
      componentLeft += component.width + gapX;
    }
    rowTop += row.height + rowGap;
  }

  const nodes = order.map((id) => {
    const task = byId.get(id);
    const point = coords.get(id) ?? { x: padding, y: padding };
    return {
      id,
      task,
      x: point.x,
      y: point.y,
      depth: depth.get(id) ?? 0,
      rank: rank.get(id) ?? 0,
      width: nodeWidth,
      height: nodeHeight,
    };
  });

  const edges = edgeList.map((edge) => {
    const fromRank = rank.get(edge.from) ?? 0;
    const toRank = rank.get(edge.to) ?? 0;
    const route = backEdges.has(edge.id)
      ? "back"
      : toRank > fromRank
        ? "down"
        : toRank === fromRank
          ? "same"
          : "back";
    return { ...edge, route };
  });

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

export function taskGraphEdgePath(from, to, edge, nodeWidth, nodeHeight) {
  if (!from || !to) return "";
  const route =
    edge?.route ?? (Math.abs(to.y - from.y) < nodeHeight * 0.6 ? "same" : to.y > from.y ? "down" : "back");
  if (route === "same") {
    const fromCenter = { x: from.x + nodeWidth / 2, y: from.y + nodeHeight / 2 };
    const toCenter = { x: to.x + nodeWidth / 2, y: to.y + nodeHeight / 2 };
    const leftToRight = toCenter.x >= fromCenter.x;
    const x1 = leftToRight ? from.x + nodeWidth : from.x;
    const y1 = fromCenter.y;
    const x2 = leftToRight ? to.x : to.x + nodeWidth;
    const y2 = toCenter.y;
    const bend = Math.max(48, Math.abs(x2 - x1) / 2);
    return `M ${x1} ${y1} C ${x1 + (leftToRight ? bend : -bend)} ${y1}, ${x2 + (leftToRight ? -bend : bend)} ${y2}, ${x2} ${y2}`;
  }
  if (route === "back") {
    const x1 = from.x + nodeWidth;
    const y1 = from.y + nodeHeight / 2;
    const x2 = to.x + nodeWidth;
    const y2 = to.y + nodeHeight / 2;
    const outerX = Math.max(from.x, to.x) + nodeWidth + MARKER_OFFSET;
    return `M ${x1} ${y1} C ${outerX} ${y1}, ${outerX} ${y2}, ${x2} ${y2}`;
  }
  const x1 = from.x + nodeWidth / 2;
  const y1 = from.y + nodeHeight;
  const x2 = to.x + nodeWidth / 2;
  const y2 = to.y;
  const midY = (y1 + y2) / 2;
  const span = (to.rank ?? 0) - (from.rank ?? 0);
  if (span > 1) {
    const direction = x2 >= x1 ? 1 : -1;
    const offset = Math.min(140, Math.max(32, Math.abs(x2 - x1) / 2 + 32));
    return `M ${x1} ${y1} C ${x1 + direction * offset} ${midY}, ${x2 + direction * offset} ${midY}, ${x2} ${y2}`;
  }
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

export function truncateGraphTitle(title, maxLength = 15) {
  const text = String(title ?? "").trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(1, maxLength - 1))}…`;
}
