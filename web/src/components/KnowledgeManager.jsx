import { useEffect, useState } from "react";
import { api } from "../api.js";

/** Per-agent private knowledge editor: knowledge/*.md|txt + handoff archive list + runtime reload. */
export default function KnowledgeManager({ agentId }) {
  const [data, setData] = useState(null);
  const [selected, setSelected] = useState("");
  const [draft, setDraft] = useState("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function load(preferName = null) {
    setBusy(true);
    setError("");
    try {
      const res = await api.agentKnowledge(agentId);
      setData(res);
      const files = res.files ?? [];
      const target =
        (preferName && files.find((file) => file.name === preferName)) ||
        (selected && files.find((file) => file.name === selected)) ||
        files[0];
      if (target) {
        setSelected(target.name);
        setDraft(target.content ?? "");
      } else {
        setSelected("");
        setDraft("");
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  function choose(file) {
    setSelected(file.name);
    setDraft(file.content ?? "");
    setMessage("");
    setError("");
  }

  async function saveFile() {
    const name = String(newName || selected || "").trim();
    if (!name) {
      setError("请选择已有文件或输入新文件名（*.md / *.txt）");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api.saveAgentKnowledge(agentId, name, draft);
      setNewName("");
      setMessage(`已保存 ${name}；点「重载 runtime」后下一轮生效`);
      await load(name);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeFile() {
    if (!selected) return;
    if (!window.confirm(`删除知识文件 ${selected}？`)) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api.deleteAgentKnowledge(agentId, selected);
      setMessage(`已删除 ${selected}`);
      await load(null);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function reloadRuntime() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api.reloadAgentKnowledge(agentId);
      setMessage("已重建 runtime，新知识下一轮生效");
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  const files = data?.files ?? [];
  const limit = data?.limits?.privateChars ?? 12000;
  const archiveCount = data?.archives?.length ?? 0;
  return (
    <div className="knowledge-manager">
      <h4 className="settings-subhead">知识管理（私有 knowledge）</h4>
      <p className="settings-note">
        私有知识 / 交接快照注入系统提示，总预算约 {limit} 字符（按文件名排序）；handoff-latest.md
        也算在内。保存后需点「重载 runtime」或重启生效。当前共 {data?.totalChars ?? 0} 字符，handoff 归档{" "}
        {archiveCount} 个。
      </p>
      {error ? <p className="form-error">{error}</p> : null}
      {message ? <p className="settings-note">{message}</p> : null}
      <div className="knowledge-manager-body">
        <div className="knowledge-files" role="listbox" aria-label="知识文件">
          {files.length ? (
            files.map((file) => (
              <button
                key={file.name}
                type="button"
                className={`knowledge-file ${selected === file.name ? "active" : ""}`}
                onClick={() => choose(file)}
                disabled={busy}
              >
                <span>{file.name}</span>
                <small>{file.chars} 字</small>
              </button>
            ))
          ) : (
            <p className="muted">还没有私有知识文件</p>
          )}
        </div>
        <div className="knowledge-editor">
          <div className="knowledge-editor-head">
            <input
              type="text"
              aria-label="知识文件名"
              placeholder="文件名（如 notes.md 或 00-rules.md）"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <button type="button" className="primary" onClick={saveFile} disabled={busy}>
              {selected && (!newName || newName === selected) ? "保存" : "保存文件"}
            </button>
            <button type="button" onClick={removeFile} disabled={busy || !selected}>
              删除
            </button>
            <button type="button" onClick={reloadRuntime} disabled={busy}>
              重载 runtime
            </button>
          </div>
          <textarea
            aria-label="知识内容"
            rows={8}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Markdown 内容…"
            spellCheck={false}
          />
          <p className="settings-note">编辑已有文件时清空上面的文件名即可；输入新文件名再保存即新建/覆盖。</p>
        </div>
      </div>
      {data?.identityFiles?.length ? (
        <p className="settings-note">
          身份/规则文件（每文件上限 {data.limits?.identityPerFile ?? 4000} 字，总上限{" "}
          {data.limits?.identityTotal ?? 10000} 字）：
          {data.identityFiles.map((file) => `${file.name}(${file.chars})`).join("、")}
        </p>
      ) : null}
    </div>
  );
}
