import { useEffect, useState } from "react";
import { api } from "../api";
import Icon from "./Icon";
import { useDialogFocus } from "../useDialogFocus";

function timeOf(ts) {
  if (!ts) return "—";
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString("zh-CN", { hour12: false });
}

function toolDetail(input) {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

export default function TurnTraceModal({ turnId, onClose }) {
  const dialogRef = useDialogFocus(onClose);
  const [turn, setTurn] = useState(null);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([api.turn(turnId), api.turnEvents(turnId).catch(() => ({ events: [] }))])
      .then(([res, eventRes]) => {
        if (alive) {
          setTurn(res.turn ?? null);
          setEvents(eventRes.events ?? []);
          setError("");
        }
      })
      .catch((err) => {
        if (alive) setError(err.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [turnId]);

  const trace = turn?.trace ?? null;
  const tools = trace?.tools ?? [];
  const context = trace?.context ?? null;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal turn-trace-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="turn 工作过程"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <h2>工作过程</h2>
            <p className="muted">
              {turn?.status ?? ""}
              {turn?.createdAt ? ` · ${timeOf(turn.createdAt)}` : ""}
              {turn?.agentId ? ` · ${turn.agentId}` : ""}
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </header>

        {error && <p className="form-error">{error}</p>}
        {loading && !turn && <p className="muted">加载中…</p>}

        {trace ? (
          <>
            {context ? (
              <p className="muted">
                {context.triggerEventId} · recent {context.recentCount} · older {context.olderSummaryChars}{" "}
                chars{context.revisionStale ? " · 编辑后上下文已过期" : ""}
              </p>
            ) : null}
            {trace.prompt ? (
              <details className="turn-trace-tools">
                <summary>Prompt 快照</summary>
                <pre className="turn-trace-text">{trace.prompt}</pre>
              </details>
            ) : null}
            {trace.text ? <pre className="turn-trace-text">{trace.text}</pre> : null}
            {tools.length > 0 && (
              <section className="turn-trace-tools">
                <h3>工具调用</h3>
                {tools.map((tool, index) => (
                  <div className="turn-trace-tool" key={`${tool.name}-${tool.at}-${index}`}>
                    <div className="turn-trace-tool-head">
                      <strong>{tool.name}</strong>
                      {tool.isError && <span className="turn-trace-error">失败</span>}
                      {tool.at ? <time>{timeOf(tool.at)}</time> : null}
                    </div>
                    <div className="turn-trace-io">
                      <span className="turn-trace-label">IN</span>
                      <pre>{toolDetail(tool.input)}</pre>
                    </div>
                    <div className="turn-trace-io">
                      <span className="turn-trace-label">OUT</span>
                      <pre>{tool.output || "（无输出）"}</pre>
                    </div>
                  </div>
                ))}
              </section>
            )}
            {events.length > 0 ? (
              <details className="turn-trace-tools">
                <summary>关联审计事件 {events.length}</summary>
                <pre className="turn-trace-text">
                  {events.map((event) => JSON.stringify(event)).join("\n")}
                </pre>
              </details>
            ) : null}
            {!trace.text && !tools.length && <p className="muted">这次 turn 没有保存到过程内容。</p>}
          </>
        ) : (
          !loading && <p className="muted">这次 turn 没有保存到过程内容（可能是旧版本或很短的 turn）。</p>
        )}
      </div>
    </div>
  );
}
