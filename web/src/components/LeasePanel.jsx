function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString("zh-CN", { hour12: false });
}

import EmptyState from "./EmptyState";

export default function LeasePanel({ rows, onOpenTask, onNew }) {
  if (!rows?.length) {
    return (
      <EmptyState
        className="compact"
        icon="tasks"
        title="当前没有活跃租约"
        description="任务被 Agent 认领并占用工作区后，这里会显示租约与到期时间。"
        actionLabel="新建任务"
        onAction={() => onNew?.()}
      />
    );
  }
  return (
    <ul className="workbench-leases">
      {rows.map((row) => (
        <li key={`${row.taskId}-${row.agentId}`}>
          <button type="button" className="workbench-lease-row" onClick={() => onOpenTask?.(row.taskId)}>
            <span className="workbench-lease-title">
              <strong>{row.agentName}</strong> · {row.taskTitle}
            </span>
            <span className="muted">
              {row.workspace?.name ?? (row.workspace ? row.workspace.path : "未绑定工作区")} ·{" "}
              {row.mode === "ro" ? "只读" : "可写"} ·{" "}
              {row.expired ? "租约过期" : `到期 ${timeOf(row.leaseUntil)}`}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
