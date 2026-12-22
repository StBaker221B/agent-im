import Avatar from "../Avatar";
import { preview } from "../../format";
import { agentToolDetail, agentToolLabel } from "../../lib/room-activity.mjs";

export default function AgentActivityContent({ rows = [], workingCount = 0, onInterruptAgent = null }) {
  if (!rows.length) {
    return (
      <div className="rp-activity" data-working-count={workingCount}>
        <p className="muted agent-activity-empty">暂无 agent 成员</p>
      </div>
    );
  }
  return (
    <div className="rp-activity" data-working-count={workingCount}>
      <div className="agent-activity-list">
        {rows.map(({ member, state, tool, text, lastMessage }) => {
          const active = state === "thinking" || state === "working";
          return (
            <div className="agent-activity-row" key={member.id}>
              <Avatar
                name={member.name}
                src={member.avatarUrl ?? null}
                alt={member.displayName || member.name}
                size={26}
              />
              <div className="agent-activity-body">
                <div className="agent-activity-top">
                  <span className="agent-activity-name">{member.displayName || member.name}</span>
                  <span className={`agent-activity-state${active ? " active" : ""}`}>
                    {active ? (tool ? "执行中" : "思考中") : state === "error" ? "异常" : "空闲"}
                  </span>
                  {onInterruptAgent && (
                    <button
                      type="button"
                      className="agent-activity-stop"
                      onClick={(event) => {
                        event.stopPropagation();
                        onInterruptAgent(member.id);
                      }}
                      title="停止该 Agent 当前轮次"
                    >
                      停止
                    </button>
                  )}
                </div>
                <div className="agent-activity-detail">
                  {tool
                    ? `正在使用 ${agentToolLabel(tool.name)}${
                        agentToolDetail(tool) ? ` · ${agentToolDetail(tool)}` : ""
                      }`
                    : active
                      ? "正在思考…"
                      : text
                        ? preview(text, 80)
                        : lastMessage
                          ? `上次：${preview(lastMessage.text, 80)}`
                          : "等待消息"}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
