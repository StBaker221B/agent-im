const KIND_LABEL = {
  approval: "审批",
  request: "请求",
  task: "任务",
  question: "问题",
  turn: "turn",
  workspace_busy: "工作区忙",
  workspace_missing: "工作区缺失",
  lease_expired: "租约过期",
  agent_read_only: "只读角色",
};

export default function NeedsMePanel({ items, onOpenTask, onOpenRoom, onAlerts }) {
  if (!items?.length) return <p className="muted">没有需要你处理的事</p>;
  return (
    <ul className="workbench-needs">
      {items.map((item) => (
        <li key={`${item.kind}-${item.id}`} className="workbench-need">
          <div className="workbench-need-text">
            <span className="badge">{KIND_LABEL[item.kind] ?? item.kind}</span>
            <strong>{item.title}</strong>
            {item.detail ? <p className="muted">{item.detail}</p> : null}
          </div>
          <div className="workbench-need-actions">
            {item.taskId && onOpenTask ? (
              <button type="button" className="ghost" onClick={() => onOpenTask(item.taskId)}>
                工作项
              </button>
            ) : null}
            {item.roomId && onOpenRoom ? (
              <button type="button" className="ghost" onClick={() => onOpenRoom(item.roomId)}>
                房间
              </button>
            ) : null}
            {item.kind === "approval" && onAlerts ? (
              <button type="button" className="ghost" onClick={onAlerts}>
                去审批
              </button>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}
