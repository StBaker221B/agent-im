import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { layoutTaskGraph, truncateGraphTitle } from "../task-graph-layout.mjs";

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

function edgePath(from, to, kind, nodeWidth, nodeHeight) {
  if (!from || !to) return "";
  const fromCenter = { x: from.x + nodeWidth / 2, y: from.y + nodeHeight / 2 };
  const toCenter = { x: to.x + nodeWidth / 2, y: to.y + nodeHeight / 2 };
  const sameRow = Math.abs(toCenter.y - fromCenter.y) < nodeHeight * 0.6;
  if (sameRow) {
    const leftToRight = toCenter.x >= fromCenter.x;
    const x1 = leftToRight ? from.x + nodeWidth : from.x;
    const y1 = fromCenter.y;
    const x2 = leftToRight ? to.x : to.x + nodeWidth;
    const y2 = toCenter.y;
    const bend = Math.max(48, Math.abs(x2 - x1) / 2);
    return `M ${x1} ${y1} C ${x1 + (leftToRight ? bend : -bend)} ${y1}, ${x2 + (leftToRight ? -bend : bend)} ${y2}, ${x2} ${y2}`;
  }
  if (toCenter.y > fromCenter.y) {
    const x1 = fromCenter.x;
    const y1 = from.y + nodeHeight;
    const x2 = toCenter.x;
    const y2 = to.y;
    const midY = Math.max(y1 + 26, (y1 + y2) / 2);
    return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
  }
  const x1 = fromCenter.x;
  const y1 = from.y;
  const x2 = toCenter.x;
  const y2 = to.y + nodeHeight;
  const midY = Math.min(y1 - 26, (y1 + y2) / 2);
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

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
  const layout = useMemo(() => layoutTaskGraph(tasks, graph), [tasks, graph]);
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
      1.05,
      Math.max(
        0.02,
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
        const scale = Math.min(3, Math.max(0.02, previous.scale * factor));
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
      const scale = Math.min(3, Math.max(0.02, previous.scale * factor));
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
      >
        <svg
          ref={svgRef}
          className="task-graph-svg"
          width="100%"
          height="100%"
          data-zoom={view.scale.toFixed(3)}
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
              markerWidth="7"
              markerHeight="7"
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
                    className={`task-graph-edge ${edge.kind}${highlighted ? " highlighted" : ""}${dimmed ? " dim" : ""}`}
                    d={edgePath(from, to, edge.kind, layout.nodeWidth, layout.nodeHeight)}
                    data-edge-kind={edge.kind}
                    data-edge-from={edge.from}
                    data-edge-to={edge.to}
                    markerEnd={edge.kind === "depends" ? "url(#task-graph-arrow)" : undefined}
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
