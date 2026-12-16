function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString("zh-CN", { hour12: false });
}

export default function LeasePanel({ rows, onOpenTask }) {
  if (!rows?.length) return <p className="muted">当前没有活跃租约</p>;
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
