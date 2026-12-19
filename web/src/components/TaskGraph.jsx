import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  TASK_GRAPH_FIT_MAX_ZOOM,
  TASK_GRAPH_FIT_MIN_ZOOM,
  TASK_GRAPH_MAX_ZOOM,
  TASK_GRAPH_MIN_ZOOM,
  isolatedTaskIds,
  layoutTaskGraph,
  shouldCollapseIsolatedTasks,
  taskGraphEdgePath,
  taskGraphLod,
  truncateGraphTitle,
} from "../task-graph-layout.mjs";

const STATUS_ORDER = ["pending", "active", "awaiting", "blocked", "failed", "done", "cancelled"];
const FALLBACK_STATUS_LABEL = {
  pending: "待处理",
  active: "进行中",
  awaiting: "等待人类",
  blocked: "阻塞",
  failed: "失败",
  done: "完成",
  cancelled: "已取消",
};

export default function TaskGraph({
  tasks = [],
  graph,
  ready,
  blockedById,
  names,
  statusLabels = FALLBACK_STATUS_LABEL,
  acceptanceOf,
  blockerText,
  titleOf,
  onOpenTask,
}) {
  const isolatedIds = useMemo(() => isolatedTaskIds(tasks), [tasks]);
  const isolatedSet = useMemo(() => new Set(isolatedIds), [isolatedIds]);
  const isolatedCount = isolatedIds.length;
  const taskSetKey = useMemo(
    () =>
      tasks
        .map(
          (task) =>
            `${task.id}:${task.parentId ?? ""}:${Array.isArray(task.dependsOn) ? task.dependsOn.join(",") : ""}`,
        )
        .join("\u0000"),
    [tasks],
  );
  const [isolatedOverride, setIsolatedOverride] = useState(null);
  useEffect(() => {
    // Filter/graph membership changes clear the manual override and return to auto.
    setIsolatedOverride(null);
  }, [taskSetKey]);
  const isolatedCollapsed = shouldCollapseIsolatedTasks(isolatedCount, isolatedOverride);
  const layoutTasks = useMemo(
    () => (isolatedCollapsed ? tasks.filter((task) => !isolatedSet.has(task.id)) : tasks),
    [tasks, isolatedCollapsed, isolatedSet],
  );
  const layout = useMemo(() => layoutTaskGraph(layoutTasks, graph), [layoutTasks, graph]);
  const emptyIsolated = isolatedCollapsed && layout.nodes.length === 0;
  const nodeById = useMemo(() => new Map(layout.nodes.map((node) => [node.id, node])), [layout.nodes]);
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  const [hoverId, setHoverId] = useState(null);
  const [panning, setPanning] = useState(false);
  const canvasRef = useRef(null);
  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const mountFitRef = useRef("");

  const fitView = useCallback(() => {
    const canvas = canvasRef.current;
    const width = canvas?.clientWidth || 900;
    const height = canvas?.clientHeight || 500;
    const scale = Math.min(
      TASK_GRAPH_FIT_MAX_ZOOM,
      Math.max(
        TASK_GRAPH_FIT_MIN_ZOOM,
        Math.min((width - 28) / Math.max(layout.width, 1), (height - 28) / Math.max(layout.height, 1)),
      ),
    );
    setView({
      scale,
      x: (width - layout.width * scale) / 2,
      y: (height - layout.height * scale) / 2,
    });
  }, [layout.width, layout.height]);

  useEffect(() => {
    const key = `${layout.width}:${layout.height}:${layout.nodes.length}`;
    if (mountFitRef.current === key) return;
    mountFitRef.current = key;
    fitView();
  }, [fitView, layout.width, layout.height, layout.nodes.length]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const svg = svgRef.current;
    if (!canvas || !svg) return undefined;
    let observer = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => fitView());
      observer.observe(canvas);
    }
    const onWheel = (event) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setView((previous) => {
        const scale = Math.min(TASK_GRAPH_MAX_ZOOM, Math.max(TASK_GRAPH_MIN_ZOOM, previous.scale * factor));
        const ratio = scale / previous.scale;
        return { scale, x: px - (px - previous.x) * ratio, y: py - (py - previous.y) * ratio };
      });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer?.disconnect();
      svg.removeEventListener("wheel", onWheel);
    };
  }, [fitView]);

  const zoomBy = (factor) => {
    const canvas = canvasRef.current;
    const width = canvas?.clientWidth || 900;
    const height = canvas?.clientHeight || 500;
    const cx = width / 2;
    const cy = height / 2;
    setView((previous) => {
      const scale = Math.min(TASK_GRAPH_MAX_ZOOM, Math.max(TASK_GRAPH_MIN_ZOOM, previous.scale * factor));
      const ratio = scale / previous.scale;
      return { scale, x: cx - (cx - previous.x) * ratio, y: cy - (cy - previous.y) * ratio };
    });
  };

  function onPointerDown(event) {
    if (event.button !== 0) return;
    if (event.target.closest?.(".task-graph-svg-node") || event.target.closest?.("button")) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: view.x,
      originY: view.y,
    };
    setPanning(true);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore capture failures
    }
  }

  function onPointerMove(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setView((previous) => ({ ...previous, x: drag.originX + dx, y: drag.originY + dy }));
  }

  function onPointerUp(event) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setPanning(false);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore release failures
    }
  }

  const adjacency = useMemo(() => {
    const map = new Map();
    const add = (a, b) => {
      if (!map.has(a)) map.set(a, new Set());
      map.get(a).add(b);
    };
    for (const edge of layout.edges) {
      add(edge.from, edge.to);
      add(edge.to, edge.from);
    }
    return map;
  }, [layout.edges]);

  function badgesFor(node) {
    const task = node.task;
    const badges = [];
    if (ready?.has(task.id)) badges.push({ label: "可认领", tone: "ready" });
    if (task.needsAttention) badges.push({ label: "需关注", tone: "attention" });
    const acceptance = acceptanceOf?.(task);
    if (acceptance) {
      badges.push({
        label: acceptance,
        tone: acceptance === "验收失败" || acceptance === "验收阻塞" ? "danger" : "acceptance",
      });
    }
    if (blockedById?.get(task.id) || task.status === "blocked") {
      badges.push({ label: "阻塞", tone: "danger" });
    }
    return badges.slice(0, 3);
  }

  function tooltipFor(node) {
    const task = node.task;
    const status = statusLabels[task.status] ?? FALLBACK_STATUS_LABEL[task.status] ?? task.status;
    const owner = task.ownerName || names?.get(task.owner) || task.owner || "未指定";
    const lines = [`${status} · ${task.title}`, `负责人：${owner}`];
    if (task.parentId) lines.push(`父任务：${titleOf ? titleOf(task.parentId) : task.parentId}`);
    const deps = Array.isArray(task.dependsOn) ? task.dependsOn.filter(Boolean) : [];
    if (deps.length) lines.push(`依赖：${deps.map((id) => (titleOf ? titleOf(id) : id)).join("、")}`);
    if (task.roomName) lines.push(`房间：${task.roomName}`);
    const blocked = blockerText ? blockerText(blockedById?.get(task.id)) : "";
    if (blocked) lines.push(`阻塞：${blocked}`);
    const acceptance = acceptanceOf?.(task);
    if (acceptance) lines.push(`验收：${acceptance}`);
    if (ready?.has(task.id)) lines.push("可认领");
    if (task.needsAttention) lines.push("需关注");
    return lines.join("\n");
  }

  const visibleNodes = layout.nodes;
  const hoveredAdjacent = hoverId ? adjacency.get(hoverId) : null;
  const lod = taskGraphLod(view.scale);
  const statuses = STATUS_ORDER.filter((status) => statusLabels[status] || FALLBACK_STATUS_LABEL[status]);

  return (
    <div className="task-graph-shell">
      <div className="task-graph-toolbar">
        <div className="task-graph-legend" aria-label="任务图图例">
          {statuses.map((status) => (
            <span className="task-graph-legend-item" key={status}>
              <i className={`task-graph-dot status-${status}`} aria-hidden="true" />
              {statusLabels[status] ?? FALLBACK_STATUS_LABEL[status]}
            </span>
          ))}
          <span className="task-graph-legend-item">
            <i className="task-graph-line solid" aria-hidden="true" />
            父子
          </span>
          <span className="task-graph-legend-item">
            <i className="task-graph-line dashed" aria-hidden="true" />
            依赖
          </span>
          <span className="task-graph-legend-item">
            <i className="task-graph-badge-sample" aria-hidden="true" />
            可认领 / 需关注 / 阻塞 / 验收
          </span>
        </div>
        <div className="task-graph-controls" role="group" aria-label="任务图视图控制">
          <button
            type="button"
            className="ghost small"
            onClick={() => zoomBy(1 / 1.15)}
            aria-label="缩小"
            title="缩小"
          >
            −
          </button>
          <span className="task-graph-zoom" aria-live="polite">
            {Math.round(view.scale * 100)}%
          </span>
          <button
            type="button"
            className="ghost small"
            onClick={() => zoomBy(1.15)}
            aria-label="放大"
            title="放大"
          >
            +
          </button>
          <button
            type="button"
            className="ghost small"
            onClick={fitView}
            aria-label="适应窗口"
            title="适应窗口"
          >
            适应窗口
          </button>
        </div>
      </div>
      <div className="task-graph-hint">拖动平移 · 滚轮缩放 · 点击节点查看详情</div>
      <div
        className={`task-graph-canvas${panning ? " panning" : ""}`}
        ref={canvasRef}
        role="group"
        aria-label="任务拓扑图"
        data-isolated-collapsed={isolatedCollapsed ? "true" : "false"}
        data-isolated-count={String(isolatedCount)}
      >
        {isolatedCount > 0 ? (
          <button
            type="button"
            className="task-graph-isolated-toggle"
            data-testid="task-graph-isolated-toggle"
            data-isolated-count={isolatedCount}
            data-isolated-collapsed={isolatedCollapsed ? "true" : "false"}
            aria-pressed={isolatedCollapsed}
            aria-label={
              isolatedCollapsed ? `展开 ${isolatedCount} 个无关联任务` : `收起 ${isolatedCount} 个无关联任务`
            }
            onClick={() => setIsolatedOverride(!isolatedCollapsed)}
          >
            {isolatedCount} 个无关联任务 · {isolatedCollapsed ? "展开" : "收起"}
          </button>
        ) : null}
        {emptyIsolated ? (
          <div className="task-graph-empty" role="status">
            当前筛选下没有有关联的任务
          </div>
        ) : null}
        <svg
          ref={svgRef}
          className="task-graph-svg"
          width="100%"
          height="100%"
          data-zoom={view.scale.toFixed(3)}
          data-lod={lod}
          data-pan-x={Math.round(view.x)}
          data-pan-y={Math.round(view.y)}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onMouseLeave={() => setHoverId(null)}
        >
          <defs>
            <marker
              id="task-graph-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="10"
              markerHeight="10"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" className="task-graph-arrow-head" />
            </marker>
          </defs>
          <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
            <g className="task-graph-svg-edges">
              {layout.edges.map((edge) => {
                const from = nodeById.get(edge.from);
                const to = nodeById.get(edge.to);
                const highlighted = Boolean(hoverId && (edge.from === hoverId || edge.to === hoverId));
                const dimmed = Boolean(hoverId && !highlighted);
                return (
                  <path
                    key={edge.id}
                    className={`task-graph-edge ${edge.kind} route-${edge.route}${highlighted ? " highlighted" : ""}${dimmed ? " dim" : ""}`}
                    d={taskGraphEdgePath(from, to, edge, layout.nodeWidth, layout.nodeHeight)}
                    data-edge-kind={edge.kind}
                    data-edge-from={edge.from}
                    data-edge-to={edge.to}
                    data-edge-route={edge.route}
                    markerEnd={
                      edge.kind === "depends" || edge.route === "back" ? "url(#task-graph-arrow)" : undefined
                    }
                  />
                );
              })}
            </g>
            <g className="task-graph-svg-nodes">
              {visibleNodes.map((node) => {
                const task = node.task;
                const status = statusLabels[task.status] ?? FALLBACK_STATUS_LABEL[task.status] ?? task.status;
                const hovered = hoverId === task.id;
                const adjacent = Boolean(hoveredAdjacent?.has(task.id));
                const dimmed = Boolean(hoverId && !hovered && !adjacent);
                const badges = badgesFor(node);
                const tooltip = tooltipFor(node);
                return (
                  <g
                    key={task.id}
                    className={`task-graph-svg-node status-${task.status}${hovered ? " hovered" : ""}${adjacent ? " adjacent" : ""}${dimmed ? " dim" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${status}：${task.title}`}
                    data-task-id={task.id}
                    data-node-x={Math.round(node.x)}
                    data-node-y={Math.round(node.y)}
                    data-node-depth={node.depth}
                    data-node-rank={node.rank}
                    transform={`translate(${node.x} ${node.y})`}
                    onMouseEnter={() => setHoverId(task.id)}
                    onMouseLeave={() => setHoverId((current) => (current === task.id ? null : current))}
                    onClick={() => onOpenTask?.(task)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onOpenTask?.(task);
                      }
                    }}
                  >
                    <title>{tooltip}</title>
                    <rect
                      className="task-graph-svg-box"
                      width={layout.nodeWidth}
                      height={layout.nodeHeight}
                      rx={10}
                    />
                    <rect
                      className="task-graph-svg-accent"
                      x={0}
                      y={10}
                      width={4}
                      height={layout.nodeHeight - 20}
                      rx={2}
                    />
                    <text className="task-graph-svg-status" x={14} y={21}>
                      {status}
                    </text>
                    <text className="task-graph-svg-title" x={14} y={40}>
                      {truncateGraphTitle(task.title, 15)}
                    </text>
                    {badges.map((badge, index) => {
                      const width = Math.max(34, badge.label.length * 12 + 10);
                      let offset = 14;
                      for (let i = 0; i < index; i += 1) {
                        offset += Math.max(34, badges[i].label.length * 12 + 10) + 4;
                      }
                      return (
                        <g
                          className={`task-graph-svg-badge tone-${badge.tone}`}
                          key={`${task.id}-${badge.label}`}
                          transform={`translate(${offset} 46)`}
                        >
                          <rect width={width} height={16} rx={8} className="task-graph-svg-badge-bg" />
                          <text x={5} y={12} className="task-graph-svg-badge-text">
                            {badge.label}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}
            </g>
          </g>
        </svg>
      </div>
    </div>
  );
}
