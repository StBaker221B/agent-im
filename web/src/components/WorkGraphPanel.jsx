import EmptyState from "./EmptyState";

const STAGE_LABEL = {
  ready: "可认领",
  pending: "待处理",
  working: "进行中",
  awaiting: "等待人类",
  blocked: "阻塞",
  done: "完成",
  cancelled: "已取消",
};

export default function WorkGraphPanel({ rows, selectedId, onSelect, onDelete, stageOf, onNew }) {
  if (!rows?.length) {
    return (
      <EmptyState
        className="compact"
        icon="tasks"
        title="还没有工作项"
        description="新建任务或认领可认领的工作项后，这里会显示工作图。"
        actionLabel="新建任务"
        onAction={() => onNew?.()}
      />
    );
  }
  return (
    <ul className="workbench-graph-list">
      {rows.map(({ task, depth, childIds }) => {
        const stage = stageOf(task);
        const active = task.id === selectedId;
        const canDelete = Boolean(onDelete) && !task.claim && !["active", "awaiting"].includes(task.status);
        return (
          <li
            key={task.id}
            className="workbench-graph-item"
            style={{ paddingLeft: `${Math.max(0, depth) * 14}px` }}
          >
            <button
              type="button"
              className={`workbench-graph-row${active ? " active" : ""}`}
              aria-pressed={active}
              onClick={() => onSelect(task.id)}
            >
              <span className="workbench-graph-text">
                <span className="workbench-graph-title">{task.title || task.id}</span>
                <span className="workbench-graph-meta">
                  <span className={`workbench-stage stage-${stage}`}>{STAGE_LABEL[stage] ?? stage}</span>
                  {task.ownerName || task.owner ? (
                    <span className="muted">{task.ownerName ?? task.owner}</span>
                  ) : null}
                  {childIds?.length ? <span className="muted">{childIds.length} 子项</span> : null}
                </span>
              </span>
              {task.needsAttention ? <span className="workbench-dot" aria-label="需要关注" /> : null}
            </button>
            {canDelete ? (
              <button
                type="button"
                className="workbench-graph-delete"
                onClick={(event) => {
                  event.stopPropagation();
                  onDelete(task);
                }}
                title="删除工作项"
                aria-label={`删除 ${task.title || task.id}`}
              >
                ×
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
