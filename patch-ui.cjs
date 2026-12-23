const fs=require('fs');
let p='web/src/components/AutomationSettings.jsx'; let s=fs.readFileSync(p,'utf8');
function rep(a,b){if(!s.includes(a))throw new Error('missing '+a.slice(0,80));s=s.replace(a,b);}
// RunHistoryModal retry
rep(`function RunHistoryModal({ rule, onClose }) {
  const [status, setStatus] = useState("");
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const dialogRef = useDialogFocus(onClose);`,`function RunHistoryModal({ rule, onClose }) {
  const [status, setStatus] = useState("");
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryBusy, setRetryBusy] = useState("");
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const dialogRef = useDialogFocus(onClose);`);
rep(`  useEffect(() => {
    load({ append: false, cursor: null });
  }, [load]);`,`  useEffect(() => {
    load({ append: false, cursor: null });
  }, [load]);

  async function handleRetry(run) {
    if (retryBusy) return;
    setRetryBusy(run.id);
    setError("");
    try {
      await api.retryAutomationRun(run.id);
      await load({ append: false, cursor: null });
    } catch (err) {
      setError(err.message || "重试失败");
    } finally {
      setRetryBusy("");
    }
  }`);
rep(`                  {run.errorCode ? <code>{run.errorCode}</code> : null}
                </div>`,`                  {run.errorCode ? <code>{run.errorCode}</code> : null}
                  {["failed", "partial", "skipped"].includes(run.status) ? (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={Boolean(retryBusy)}
                      onClick={() => handleRetry(run)}
                    >
                      {retryBusy === run.id ? "重试中…" : "手动重试"}
                    </button>
                  ) : null}
                </div>`);
// AutomationSettings dry run state/handler
rep(`  const [secret, setSecret] = useState(null);
  const [busyId, setBusyId] = useState("");`,`  const [secret, setSecret] = useState(null);
  const [busyId, setBusyId] = useState("");
  const [dryRun, setDryRun] = useState(null);
  const [dryRunBusy, setDryRunBusy] = useState("");`);
rep(`  const handleToggle = async (rule) => {`,`  const handleDryRun = async (rule) => {
    setDryRunBusy(rule.id);
    setMessage(null);
    try {
      const preview = await api.dryRunAutomation(rule.id);
      setDryRun({ ...preview, ruleName: preview.ruleName ?? rule.name });
    } catch (err) {
      setMessage({ kind: "error", text: err.message || "试运行失败" });
    } finally {
      setDryRunBusy("");
    }
  };

  const handleToggle = async (rule) => {`);
// insert dry-run preview panel before automation-list
rep(`      {visibleRules.length > 0 ? (
        <div className="automation-list">`,`      {dryRun ? (
        <div className="settings-note" role="status">
          <p>
            <strong>试运行（不产生副作用）：{dryRun.ruleName}</strong>{" "}
            <button type="button" className="ghost small" onClick={() => setDryRun(null)}>
              关闭
            </button>
          </p>
          <p>
            条件匹配：{dryRun.conditions?.matched ? "是" : "否"} · 可运行：{dryRun.wouldRun ? "是" : "否"}
            {dryRun.warnings?.length ? ` · 提示：${dryRun.warnings.join(", ")}` : ""}
          </p>
          <p>
            动作预览：
            {(dryRun.actions ?? [])
              .map((action) => `${action.index + 1}. ${labelForAction(action.type)}${action.summary ? `（${action.summary}）` : ""}`)
              .join("；") || "无"}
          </p>
        </div>
      ) : null}

      {visibleRules.length > 0 ? (
        <div className="automation-list">`);
// button in card actions
rep(`                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setHistoryRule(rule)}
                    disabled={busy}
                  >
                    运行历史
                  </button>`,`                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => handleDryRun(rule)}
                    disabled={busy || Boolean(dryRunBusy)}
                  >
                    {dryRunBusy === rule.id ? "试运行中…" : "试运行"}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setHistoryRule(rule)}
                    disabled={busy}
                  >
                    运行历史
                  </button>`);
fs.writeFileSync(p,s);
