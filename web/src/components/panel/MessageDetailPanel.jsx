import Avatar from "../Avatar";
import Icon from "../Icon";
import { attachmentFromMessage, isPreviewableKind, resolvePreviewKind } from "../../lib/right-panel.mjs";
import { timeShort } from "../../format";

function mediaSrc(url) {
  return `/api/media?uri=${encodeURIComponent(url)}`;
}

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fullTime(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return String(ts);
  return date.toLocaleString("zh-CN", { hour12: false });
}

function deliveryRows(delivery, room) {
  if (!delivery || typeof delivery !== "object") return [];
  const members = new Map((room?.members ?? []).map((member) => [member.id, member]));
  const statuses = delivery.statuses && typeof delivery.statuses === "object" ? delivery.statuses : {};
  return Object.entries(statuses).map(([id, status]) => ({
    id,
    name: members.get(id)?.displayName || members.get(id)?.name || id,
    status,
  }));
}

export default function MessageDetailPanel({
  room = null,
  message = null,
  snapshot = false,
  agentsById = new Map(),
  parentMessage = null,
  reactionList = [],
  onCopyLink,
  onJump,
  onReply,
  onOpenThread,
  onOpenTask,
  onOpenFilePreview,
  onOpenTrace,
  onClose,
}) {
  if (!message) {
    return (
      <div className="rp-detail">
        <p className="muted rp-placeholder">消息不可用或已被清理。</p>
        {onClose ? (
          <button type="button" className="ghost small" onClick={onClose}>
            关闭
          </button>
        ) : null}
      </div>
    );
  }
  const agent = agentsById?.get?.(message.sender) ?? null;
  const name = message.displayName || message.senderName || message.sender || "未知";
  const fileName = message.fileInfo?.name || message.text || "文件";
  const attachment = message.msgtype === "m.file" && message.url ? attachmentFromMessage(message) : null;
  const previewKind = attachment
    ? resolvePreviewKind({
        mimetype: attachment.mimetype,
        name: attachment.name,
        size: attachment.size,
      })
    : null;
  const canPreview = Boolean(attachment && isPreviewableKind(previewKind) && onOpenFilePreview);
  const delivery = message.delivery;
  const deliveryList = deliveryRows(delivery, room);
  const targetedList = deliveryRows(delivery?.targeted, room);
  const reactionCounts = new Map();
  for (const reaction of Array.isArray(reactionList) ? reactionList : []) {
    const entry = reactionCounts.get(reaction.key) ?? { key: reaction.key, count: 0, senders: [] };
    entry.count += 1;
    entry.senders.push(reaction.sender);
    reactionCounts.set(reaction.key, entry);
  }
  const copyText = () => {
    if (!message.text) return;
    navigator.clipboard?.writeText(message.text).catch(() => {});
  };

  return (
    <div className="rp-detail">
      <div className="rp-detail-head">
        <Avatar name={message.senderName || name} src={message.avatarUrl ?? null} alt={name} size={36} />
        <div className="rp-detail-who">
          <strong>{name}</strong>
          <span className="muted">
            {message.sender}
            {agent?.runtime ? ` · ${agent.runtime}` : ""}
          </span>
          <span className="muted">{fullTime(message.createdAt)}</span>
        </div>
      </div>

      {snapshot ? (
        <p className="rp-detail-note" role="note">
          该消息不在当前已加载窗口，部分详情（已读/回应）可能不完整。
        </p>
      ) : null}

      {message.edited ? (
        <p className="rp-detail-meta">
          <span className="search-badge">已编辑</span>
          {message.editedAt ? <span className="muted"> {timeShort(message.editedAt)}</span> : null}
        </p>
      ) : null}

      <div className="rp-detail-body">
        {message.redacted ? (
          <p className="msg-redacted">消息已撤回</p>
        ) : message.msgtype === "m.image" && message.url ? (
          <img className="rp-detail-media" src={mediaSrc(message.url)} alt={fileName} loading="lazy" />
        ) : message.msgtype === "m.audio" && message.url ? (
          <audio className="media-audio" controls preload="metadata" src={mediaSrc(message.url)} />
        ) : message.msgtype === "m.video" && message.url ? (
          <video className="media-video" controls preload="metadata" src={mediaSrc(message.url)} />
        ) : attachment ? (
          <div className="rp-detail-file">
            <div className="rp-detail-file-info">
              <Icon name="file" size={18} />
              <span>
                <strong>{fileName}</strong>
                <span className="muted">
                  {[formatSize(attachment.size), attachment.mimetype].filter(Boolean).join(" · ")}
                </span>
              </span>
            </div>
            <div className="rp-detail-file-actions">
              {canPreview ? (
                <button type="button" className="primary small" onClick={() => onOpenFilePreview(message)}>
                  预览
                </button>
              ) : null}
              <a
                className="ghost small"
                href={mediaSrc(attachment.url)}
                download={attachment.name}
                target="_blank"
                rel="noreferrer"
              >
                下载
              </a>
            </div>
          </div>
        ) : (
          <p className="rp-detail-text">{message.text}</p>
        )}
      </div>

      {message.replyTo ? (
        <div className="rp-detail-reply">
          <span className="muted">回复</span>
          {parentMessage ? (
            <button type="button" className="link-btn" onClick={() => onJump?.(parentMessage.id)}>
              {parentMessage.displayName || parentMessage.senderName}：{parentMessage.text}
            </button>
          ) : (
            <button type="button" className="link-btn" onClick={() => onJump?.(message.replyTo)}>
              {message.replyTo}
            </button>
          )}
        </div>
      ) : null}

      <div className="rp-detail-links">
        {message.taskId ? (
          <button type="button" className="ghost small" onClick={() => onOpenTask?.(message.taskId)}>
            打开任务
          </button>
        ) : null}
        {onOpenThread ? (
          <button type="button" className="ghost small" onClick={() => onOpenThread(message)}>
            打开讨论
          </button>
        ) : null}
        {message.turnId && onOpenTrace ? (
          <button type="button" className="ghost small" onClick={() => onOpenTrace(message.turnId)}>
            查看过程
          </button>
        ) : null}
      </div>

      {deliveryList.length ? (
        <div className="rp-detail-section">
          <h3>
            已读 {delivery?.read ?? 0}/{delivery?.total ?? deliveryList.length}
          </h3>
          <ul className="rp-detail-delivery">
            {deliveryList.map((item) => (
              <li key={item.id}>
                <span>{item.name}</span>
                <span className="muted">{item.status === "read" ? "已读" : "未读"}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {targetedList.length ? (
        <div className="rp-detail-section">
          <h3>
            @ 已读 {delivery?.targeted?.read ?? 0}/{delivery?.targeted?.total ?? targetedList.length}
          </h3>
          <ul className="rp-detail-delivery">
            {targetedList.map((item) => (
              <li key={item.id}>
                <span>{item.name}</span>
                <span className="muted">{item.status === "read" ? "已读" : "未读"}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {reactionCounts.size ? (
        <div className="rp-detail-section">
          <h3>回应</h3>
          <div className="rp-detail-reactions">
            {[...reactionCounts.values()].map((item) => (
              <span key={item.key} className="search-badge">
                {item.key} {item.count}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <div className="rp-detail-actions">
        {message.text && !message.redacted ? (
          <button type="button" className="ghost small" onClick={copyText}>
            复制文本
          </button>
        ) : null}
        {onCopyLink ? (
          <button type="button" className="ghost small" onClick={() => onCopyLink(message)}>
            复制链接
          </button>
        ) : null}
        {onReply ? (
          <button type="button" className="ghost small" onClick={() => onReply(message)}>
            回复
          </button>
        ) : null}
        {onJump ? (
          <button type="button" className="ghost small" onClick={() => onJump(message.id)}>
            {snapshot ? "加载并定位" : "在会话中定位"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
