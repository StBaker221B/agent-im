import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
import MarkdownText from "./Markdown";
import RoomSettingsModal from "./RoomSettingsModal";
import TurnTraceModal from "./TurnTraceModal";
import { attachmentFromMessage, isPreviewableKind, resolvePreviewKind } from "../lib/right-panel.mjs";
import { colorFor, dayLabel, preview, sameRun, shouldShowDay, timeShort } from "../format";
import { runtimeLabel } from "../runtime";
import {
  composeDecisionTray,
  decisionChoices,
  decisionState,
  decisionWaitLabel,
  dismissDecisionChunks,
  filterPendingDecisions,
} from "../lib/decisions";
import { formatLiveText } from "../lib/live-text";
import { CHAT_EMOJIS, insertEmojiAt } from "../emoji-input.mjs";
import { uploadHint } from "../upload-meta.mjs";
import { emojiOnlyClass } from "../emoji-only.mjs";
import { readRoomDraft, writeRoomDraft } from "../room-drafts.mjs";
import { mentionHighlightNames, mentionTokenFor } from "../lib/mention-handles";
import { messageMentionsViewer } from "../lib/mention-view.mjs";
import {
  agentToolDetail,
  agentToolLabel,
  countWorkingAgents,
  deriveAgentOverview,
} from "../lib/room-activity.mjs";
import ImageLightbox from "./ImageLightbox";

const MAX_ATTACHMENTS = 9;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mediaSrc(url) {
  return `/api/media?uri=${encodeURIComponent(url)}`;
}

function previewLabel(message) {
  if (!message) return "";
  const text = message.text ?? "";
  if (message.msgtype === "m.image") return `[图片] ${text}`.trim();
  if (message.msgtype === "m.audio") return `[音频] ${text}`.trim();
  if (message.msgtype === "m.video") return `[视频] ${text}`.trim();
  if (message.msgtype === "m.file") return `[文件] ${text}`.trim();
  return text;
}

function formatSize(n) {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function toolFromRequest(text) {
  const match = /申请工具：([^\s（(]+)/.exec(text ?? "");
  return match?.[1] ?? "工具";
}

function decisionBasisLabel(basis) {
  return (
    {
      resolved: "已解决",
      premise_invalid: "前提不成立",
      superseded: "被取代",
      request_gone: "请求已结束",
    }[basis] ?? basis
  );
}

// A decision card should show the few lines the human must act on, not the
// agent's whole report. Skip code blocks/tables/log noise and prefer lines
// that contain the actual ask.
function summarizeDecision(text) {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const kept = [];
  let inCode = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !trimmed) continue;
    if (/^\|.*\|$/.test(trimmed)) continue;
    kept.push(trimmed);
  }
  const askIndex = kept.findIndex((line) =>
    /(需要你|请给一句|是否允许|允许跑|请批准|请确认|请授权|需要.*决定|请\s*@|approval|permission|approve)/i.test(
      line,
    ),
  );
  // Keep the ask line and the items that follow it (e.g. "决定 3 件事" plus
  // the three bullets), instead of only lines that happen to repeat keywords.
  const picked =
    askIndex >= 0
      ? kept.slice(askIndex, askIndex + 8)
      : kept.filter((line) => !/^#{1,6}\s/.test(line)).slice(0, 3);
  let out = picked
    .join("\n")
    .trim()
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
  if (!out) out = (kept[0] ?? "").replace(/\*\*(.*?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
  return out.length > 900 ? `${out.slice(0, 897)}…` : out;
}

function MediaImage({ src, alt, width, height }) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className="media-failed" role="img" aria-label={`${alt}：图片加载失败`}>
        <span>图片加载失败，可能网络中断或文件不可用。</span>
        <button
          type="button"
          className="ghost small"
          onClick={() => {
            setFailed(false);
            setAttempt((value) => value + 1);
          }}
        >
          重试
        </button>
      </div>
    );
  }
  return (
    <img
      key={attempt}
      className="media-img"
      src={src}
      alt={alt}
      width={width || undefined}
      height={height || undefined}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

function renderContent(message, pattern, onOpenImage, onOpenFilePreview) {
  const fileName = message.fileInfo?.name || message.text || "文件";
  if (message.redacted) return <span className="msg-redacted">消息已撤回</span>;
  const caption = message.text && message.text !== fileName ? message.text : "";
  if (message.msgtype === "m.image" && message.url) {
    const width = message.fileInfo?.w;
    const height = message.fileInfo?.h;
    const src = mediaSrc(message.url);
    const alt = caption || fileName || "图片";
    return (
      <div className="media-message">
        <button
          type="button"
          className="media-open"
          onClick={() => onOpenImage?.({ id: message.id, src, alt, caption, fileName })}
          aria-label={`查看大图：${alt}`}
        >
          <MediaImage src={src} alt={alt} width={width} height={height} />
          <span className="media-open-hint">查看大图</span>
        </button>
        {caption && <div className="media-caption">{caption}</div>}
      </div>
    );
  }
  if ((message.msgtype === "m.audio" || message.msgtype === "m.video") && message.url) {
    const src = mediaSrc(message.url);
    return (
      <div className="media-message">
        {message.msgtype === "m.audio" ? (
          <audio className="media-audio" controls preload="metadata" src={src} aria-label={fileName} />
        ) : (
          <video className="media-video" controls preload="metadata" src={src} aria-label={fileName} />
        )}
        <div className="media-caption media-meta">
          <span>{caption || fileName}</span>
          <a className="media-download" href={src} download={fileName} target="_blank" rel="noreferrer">
            下载
          </a>
        </div>
      </div>
    );
  }
  if (message.msgtype === "m.file" && message.url) {
    const attachment = attachmentFromMessage(message);
    const previewable =
      onOpenFilePreview &&
      attachment &&
      isPreviewableKind(
        resolvePreviewKind({
          mimetype: attachment.mimetype,
          name: attachment.name,
          size: attachment.size,
        }),
      );
    if (previewable) {
      return (
        <div className="media-message">
          <div className="file-card-row">
            <button
              type="button"
              className="file-card"
              onClick={() => onOpenFilePreview(message)}
              aria-label={`预览文件 ${fileName}`}
            >
              <Icon name="paperclip" size={16} />
              <span className="file-name">{fileName}</span>
              <span className="file-size">{formatSize(message.fileInfo?.size)}</span>
            </button>
            <a
              className="file-download"
              href={mediaSrc(message.url)}
              download={fileName}
              target="_blank"
              rel="noreferrer"
              aria-label={`下载 ${fileName}`}
            >
              下载
            </a>
          </div>
          {caption && <div className="media-caption">{caption}</div>}
        </div>
      );
    }
    return (
      <div className="media-message">
        <a
          className="file-card"
          href={mediaSrc(message.url)}
          download={fileName}
          target="_blank"
          rel="noreferrer"
        >
          <Icon name="paperclip" size={16} />
          <span className="file-name">{fileName}</span>
          <span className="file-size">{formatSize(message.fileInfo?.size)}</span>
        </a>
        {caption && <div className="media-caption">{caption}</div>}
      </div>
    );
  }
  const emojiOnly = emojiOnlyClass(message.text);
  if (emojiOnly) {
    return (
      <div className={emojiOnly} title={message.text.trim()}>
        {message.text.trim()}
      </div>
    );
  }
  return <MarkdownText text={message.text} pattern={pattern} />;
}

export default function ChatView({
  room,
  messages,
  human,
  agentsById,
  activity,
  presence,
  live,
  reactions,
  threadCounts,
  threadUnread,
  hasMore,
  loadingOlder,
  onLoadMore,
  onReact,
  onUnreact,
  onOpenThread,
  onOpenMessageDetail,
  onOpenFilePreview,
  replyRequest = null,
  onEditMessage,
  onDeleteMessage,
  onCopyLink,
  sending,
  uploading,
  uploadMaxMb = 25,
  focusId,
  focusNonce = 0,
  jumpNotice = null,
  onRetryJump,
  onSend,
  onTyping,
  onUpload,
  onPause,
  onResume,
  onInterruptAgent,
  onInterruptRoom = null,
  onOpenActivityTab,
  onOpenInRoomSearch,
  onTogglePanel,
  panelState = null,
  agentOverview: agentOverviewProp = null,
  onInvite,
  onApproveTool,
  onDismissDecision,
  onDismissDecisions,
  onRestoreDecisions,
  onRestoreDecisionInvalidation,
  onApproveRoom,
  onDenyTool,
  onDenyRoom,
  onDelete,
  onLeave,
  onHide,
  canDelete = true,
  onProfile,
  onBack,
  onRoomSaved,
  onOpenTask,
}) {
  const [value, setValue] = useState(() => readRoomDraft(room?.id, human?.id));
  const [replyTarget, setReplyTarget] = useState(null);
  const [mention, setMention] = useState(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [trayExpanded, setTrayExpanded] = useState(false);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionNow, setDecisionNow] = useState(() => Date.now());
  const [attachments, setAttachments] = useState([]);
  const [attachmentNotice, setAttachmentNotice] = useState("");
  const [sendError, setSendError] = useState("");
  const [queueSending, setQueueSending] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [otherAnswerFor, setOtherAnswerFor] = useState(null);
  const [otherAnswer, setOtherAnswer] = useState("");
  const [answerSending, setAnswerSending] = useState(false);
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  const [traceTurnId, setTraceTurnId] = useState(null);
  const [imageLightbox, setImageLightbox] = useState(null);
  const [inputEmojiOpen, setInputEmojiOpen] = useState(false);
  const [messageMenu, setMessageMenu] = useState(null);
  const messageMenuRef = useRef(null);
  const lastReplyNonceRef = useRef(null);
  const messageMenuTriggerRef = useRef(null);
  const closeRoomSettings = useCallback(() => setRoomSettingsOpen(false), []);
  const logRef = useRef(null);
  const inputRef = useRef(null);
  const fileRef = useRef(null);
  const nearBottom = useRef(true);
  const typingTimer = useRef(null);
  const attachmentSeq = useRef(0);
  const attachmentsRef = useRef([]);
  const longPressRef = useRef(null);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(
    () => () => {
      for (const item of attachmentsRef.current) {
        if (item.preview) URL.revokeObjectURL(item.preview);
      }
    },
    [],
  );

  const members = useMemo(() => room?.members ?? [], [room]);
  const memberById = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const presenceOf = (member) => {
    if (!member) return "offline";
    const raw = presence?.agents?.[member.id] ?? presence?.humans?.[member.matrixId] ?? "offline";
    if (raw === "working" || raw === "paused") return "away";
    if (raw === "idle" || raw === "online") return "online";
    return raw;
  };
  const messageById = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const agentIds = useMemo(() => new Set(agentsById.keys()), [agentsById]);
  const imageGallery = useMemo(
    () =>
      messages
        .filter((m) => m.msgtype === "m.image" && m.url && !m.redacted)
        .map((m) => {
          const fileName = m.fileInfo?.name || m.text || "图片";
          const caption = m.text && m.text !== fileName ? m.text : "";
          return {
            id: m.id,
            src: mediaSrc(m.url),
            alt: fileName || "图片",
            caption,
            fileName,
          };
        }),
    [messages],
  );
  const floorMember = activity?.floor ? memberById.get(activity.floor) : null;
  // A human can hold the floor after an interrupt; that is not "thinking".
  const floorAgent = floorMember?.kind === "agent" ? floorMember : null;
  const queuedMembers = (activity?.queued ?? [])
    .map((id) => memberById.get(id))
    .filter((member) => member?.kind === "agent");
  // Bus mode has no floor: parallel agents show up as thinking/working states.
  // Remote agents' activity arrives over SSE only (no local engine floor), so
  // treat live.active entries as thinking members as well.
  const thinkingMembers = useMemo(() => {
    const thinkingById = new Map(
      Object.entries(activity?.states ?? {})
        .filter(
          ([id, state]) =>
            (state === "thinking" || state === "working") && id !== activity?.floor && memberById.has(id),
        )
        .map(([id]) => [id, memberById.get(id)]),
    );
    for (const item of Object.values(live ?? {})) {
      if (item?.roomId !== room?.id || !item.active || !memberById.has(item.agentId)) continue;
      if (!thinkingById.has(item.agentId)) thinkingById.set(item.agentId, memberById.get(item.agentId));
    }
    return [...thinkingById.values()];
  }, [activity?.states, activity?.floor, live, room?.id, memberById]);
  const pendingDecisions = useMemo(
    () =>
      filterPendingDecisions(messages, {
        humanId: human.id,
        agentsById,
        agentIds,
        messageById,
        dismissedDecisions: room?.dismissedDecisions ?? [],
      }),
    [messages, human.id, agentsById, agentIds, messageById, room?.dismissedDecisions],
  );
  useEffect(() => {
    setTrayExpanded(false);
    setDecisionBusy(false);
  }, [room?.id]);
  useEffect(() => {
    if (!pendingDecisions.length) return undefined;
    setDecisionNow(Date.now());
    const timer = setInterval(() => setDecisionNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [pendingDecisions.length, room?.id]);
  const decisionTray = useMemo(() => composeDecisionTray(pendingDecisions), [pendingDecisions]);
  const dismissedRelevant = useMemo(() => {
    const ids = Array.isArray(room?.dismissedDecisions) ? room.dismissedDecisions : [];
    return ids.filter((id) => {
      const message = messageById.get(id);
      return Boolean(message) && !decisionState(message);
    });
  }, [room, messageById]);
  const viewerMentionPattern = useMemo(() => {
    const self = members.find(
      (member) =>
        member.id === human?.id ||
        member.id === human?.matrixId ||
        member.matrixId === human?.id ||
        member.matrixId === human?.matrixId,
    );
    const names = mentionHighlightNames([self ?? human].filter(Boolean))
      .map(escapeRegExp)
      .sort((a, b) => b.length - a.length);
    if (room?.kind !== "dm") names.unshift("all");
    return names.length ? new RegExp(`@(?:${names.join("|")})`, "gu") : null;
  }, [members, human, room?.kind]);
  const agentMembers = useMemo(() => members.filter((m) => m.kind === "agent"), [members]);
  const mentionMembers = useMemo(
    () => members.filter((m) => m.kind === "agent" || (m.kind === "human" && m.id !== human.id)),
    [members, human.id],
  );
  const liveAgents = Object.values(live ?? {}).filter((item) => {
    if (item.roomId !== room?.id) return false;
    // Remote live events may only report active state before any tool/text.
    if (!item.text && !item.tools?.length && !item.active) return false;
    // The finalized message lands through polling; drop the duplicate stream
    // bubble as soon as a message from this turn is visible.
    if (item.startedAt) {
      const finalized = messages.some(
        (m) => m.sender === item.agentId && (m.createdAt ?? 0) >= item.startedAt,
      );
      if (finalized) return false;
    }
    return true;
  });

  const liveByAgent = useMemo(
    () =>
      new Map(
        Object.values(live ?? {})
          .filter((item) => item.roomId === room?.id)
          .map((item) => [item.agentId, item]),
      ),
    [live, room?.id],
  );
  const derivedAgentOverview = useMemo(
    () => deriveAgentOverview({ room, agentsById, activity, live, messages }),
    [room, agentsById, activity, live, messages],
  );
  const agentOverview = Array.isArray(agentOverviewProp) ? agentOverviewProp : derivedAgentOverview;

  function stopAllActive() {
    if (onInterruptRoom) {
      onInterruptRoom();
      return;
    }
    if (!onInterruptAgent) return;
    for (const row of agentOverview) {
      if (row.state === "thinking" || row.state === "working") onInterruptAgent(row.member.id);
    }
  }
  useEffect(() => {
    if (!onInterruptRoom) return undefined;
    const onEscape = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat) return;
      if (messageMenu || inputEmojiOpen) return;
      if (
        document.querySelector(
          ".modal-backdrop, .image-lightbox, .command-backdrop, .room-settings-backdrop, [role='dialog'], .ctx-menu",
        )
      )
        return;
      if (replyTarget) {
        event.preventDefault();
        setReplyTarget(null);
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest?.(".right-panel input, .right-panel textarea, .right-panel [contenteditable='true']")
      ) {
        return;
      }
      event.preventDefault();
      onInterruptRoom();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [onInterruptRoom, messageMenu, inputEmojiOpen, replyTarget]);
  const workingCount = countWorkingAgents(agentOverview);
  const panelOpen = Boolean(panelState?.open);
  const panelActiveType = panelState?.activeTabId ?? null;
  const panelTabCount = Number(panelState?.tabCount ?? panelState?.tabs?.length ?? 0);
  const panelActivityActive = panelOpen && panelActiveType === "activity";
  const panelSearchActive = panelOpen && panelActiveType === "search";
  const thinkingDetails = useMemo(() => {
    const list = [...thinkingMembers];
    if (floorAgent && !list.some((member) => member.id === floorAgent.id)) list.unshift(floorAgent);
    return list.map((member) => ({
      member,
      tool: liveByAgent.get(member.id)?.tools?.at(-1) ?? null,
    }));
  }, [thinkingMembers, floorAgent, liveByAgent]);

  const lastId = messages.at(-1)?.id;
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    if (nearBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastId, room?.id]);

  useEffect(() => {
    // Opening a conversation always lands on the newest message, even if the
    // previous room was scrolled up.
    nearBottom.current = true;
    const el = logRef.current;
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [room?.id]);

  useEffect(() => {
    if (!focusId) return;
    const el = logRef.current?.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.classList.add("focus");
    const timer = setTimeout(() => el.classList.remove("focus"), 2500);
    return () => clearTimeout(timer);
  }, [focusId, focusNonce, lastId]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 150) + "px";
  }, [value]);

  useEffect(() => {
    if (!inputEmojiOpen) return undefined;
    const closeOutside = (event) => {
      if (event.target?.closest?.("[data-emoji-picker]")) return;
      setInputEmojiOpen(false);
    };
    const closeEscape = (event) => {
      if (event.key !== "Escape") return;
      setInputEmojiOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeEscape);
    };
  }, [inputEmojiOpen]);

  function closeMessageMenu(restoreFocus = true) {
    const trigger = messageMenuTriggerRef.current;
    setMessageMenu(null);
    if (restoreFocus && trigger && document.contains(trigger)) {
      requestAnimationFrame(() => {
        if (document.contains(trigger)) trigger.focus();
      });
    }
  }

  useEffect(() => {
    if (!replyRequest?.message) return;
    if (replyRequest.nonce === lastReplyNonceRef.current) return;
    lastReplyNonceRef.current = replyRequest.nonce;
    setReplyTarget(replyRequest.message);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [replyRequest]);

  useEffect(() => {
    if (!messageMenu) return undefined;
    const focusTimer = requestAnimationFrame(() => {
      messageMenuRef.current?.querySelector('[role="menuitem"]:not([disabled])')?.focus();
    });
    const closeOutside = (event) => {
      if (event.target?.closest?.("[data-msg-menu]")) return;
      setMessageMenu(null);
    };
    const closeOnKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMessageMenu();
        return;
      }
      if (event.key === "Tab") {
        setMessageMenu(null);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const menuEl = messageMenuRef.current;
      if (!menuEl || !menuEl.contains(document.activeElement)) return;
      const items = [...menuEl.querySelectorAll('[role="menuitem"]:not([disabled])')];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement);
      let next;
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = items.length - 1;
      else if (event.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
      else next = current <= 0 ? items.length - 1 : current - 1;
      items[next]?.focus();
    };
    const closeOnScroll = () => setMessageMenu(null);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnKey);
    window.addEventListener("resize", closeOnScroll);
    window.addEventListener("scroll", closeOnScroll, true);
    return () => {
      cancelAnimationFrame(focusTimer);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnKey);
      window.removeEventListener("resize", closeOnScroll);
      window.removeEventListener("scroll", closeOnScroll, true);
    };
  }, [messageMenu]);

  useLayoutEffect(() => {
    if (!messageMenu || !messageMenuRef.current) return;
    const menuEl = messageMenuRef.current;
    const rect = menuEl.getBoundingClientRect();
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const nextY = Math.max(8, Math.min(messageMenu.y, maxTop));
    const nextX = Math.max(8, Math.min(messageMenu.x, maxLeft));
    if (Math.abs(nextY - messageMenu.y) > 0.5 || Math.abs(nextX - messageMenu.x) > 0.5) {
      setMessageMenu((previous) => (previous ? { ...previous, x: nextX, y: nextY } : previous));
    }
  }, [messageMenu]);

  const candidates = useMemo(() => {
    if (!mention || dismissed) return [];
    const q = mention.query;
    const all = [];
    if (room?.kind !== "dm" && "all".startsWith(q)) {
      all.push({ id: "__all__", name: "all", displayName: "全员", kind: "mention-all" });
    }
    return [
      ...all,
      ...mentionMembers
        .filter(
          (m) =>
            m.name.toLowerCase().startsWith(q) ||
            (m.displayName ?? "").toLowerCase().startsWith(q) ||
            (m.role ?? "").toLowerCase().startsWith(q),
        )
        .sort((a, b) =>
          String(a.displayName ?? a.name).localeCompare(String(b.displayName ?? b.name), "zh-CN"),
        ),
    ];
  }, [mention, dismissed, mentionMembers, room?.kind]);

  if (!room) return null;

  const menuMessage = messageMenu?.message ?? null;
  const menuMine = Boolean(menuMessage && menuMessage.sender === human.id);
  const menuReactions = menuMessage ? (reactions?.[menuMessage.id] ?? []) : [];
  const menuOwnLike = menuReactions.find((item) => item.key === "👍" && item.sender === human.id);
  const menuLiked = Boolean(menuOwnLike);
  const menuThreadCount = menuMessage ? (threadCounts?.[menuMessage.id] ?? 0) : 0;
  const menuThreadUnread = menuMessage ? (threadUnread?.[menuMessage.id] ?? 0) : 0;
  const menuCopyable = menuMessage
    ? menuMessage.redacted
      ? ""
      : menuMessage.msgtype === "m.text"
        ? String(menuMessage.text ?? "")
        : preview(previewLabel(menuMessage))
    : "";

  const peer = room.kind === "dm" ? (room.members.find((m) => m.id !== human.id) ?? human) : null;
  const peerAgent = peer ? agentsById.get(peer.id) : null;
  const peerIsHuman = Boolean(peer && peer.kind === "human" && !peerAgent);
  const subtitle =
    room.kind === "dm" && peer
      ? peerIsHuman
        ? `@${peer.name} · 人类`
        : `@${peer.name} · ${runtimeLabel(peerAgent?.runtime)} · ${
            peerAgent?.status === "working" ? "思考中" : "在线"
          }`
      : `${room.members.length} 位成员 · ${members
          .filter((m) => m.id !== human.id)
          .map((m) => m.displayName)
          .join("、")}`;
  const accent = peer ? colorFor(peer.name) : null;

  function confirmDelete() {
    const label = room.kind === "dm" ? peer?.displayName || room.name : room.name;
    if (room.kind === "dm") {
      if (window.confirm(`隐藏与「${label}」的聊天？不会退出或删除聊天记录；新消息会重新显示。`)) onHide?.();
      return;
    }
    if (canDelete) {
      if (window.confirm(`解散群聊「${label}」？所有成员都会失去这个群。`)) onDelete();
      return;
    }
    if (window.confirm(`退出群聊「${label}」？群仍会对其他成员保留。`)) onLeave?.();
  }

  function notifyTyping(active) {
    if (typingTimer.current) clearTimeout(typingTimer.current);
    if (!active) {
      onTyping?.(false);
      return;
    }
    typingTimer.current = setTimeout(() => onTyping?.(true), 350);
  }

  function updateValue(next) {
    setValue(next);
    writeRoomDraft(room?.id, next, human?.id);
  }

  function onInput(e) {
    const next = e.target.value;
    updateValue(next);
    setDismissed(false);
    notifyTyping(Boolean(next.trim()));
    const caret = e.target.selectionStart ?? next.length;
    const before = next.slice(0, caret);
    // Allow a second @ after CJK text/punctuation without requiring a space,
    // e.g. "@pilot2-lead 现在@". ASCII words stay excluded to avoid emails.
    const m = before.match(/(?:^|[^\w@])@([\p{L}\p{N}._=-]*)$/u);
    if (m) {
      setMention({ query: m[1].toLowerCase(), start: before.length - m[1].length - 1 });
      setMentionIndex(0);
    } else {
      setMention(null);
    }
  }

  function insertMention(member) {
    if (!mention) return;
    const el = inputRef.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, mention.start);
    const pad = before && !/\s$/.test(before) ? " " : "";
    const token = mentionTokenFor(member, members);
    const next = `${before}${pad}${token} ${value.slice(caret)}`;
    updateValue(next);
    setMention(null);
    setDismissed(true);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = (before + pad + token + " ").length;
      el.setSelectionRange(pos, pos);
    });
  }

  function insertEmoji(emoji) {
    const el = inputRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? start;
    const next = insertEmojiAt(value, emoji, start, end);
    updateValue(next.value);
    setDismissed(false);
    setMention(null);
    setInputEmojiOpen(false);
    notifyTyping(true);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }

  function pickReaction(messageId, emoji) {
    const own = (reactions?.[messageId] ?? []).find((item) => item.key === emoji && item.sender === human.id);
    if (own && onUnreact) onUnreact(own.id);
    else onReact?.(messageId, emoji);
    setReactionPickerForClosed();
  }

  function setReactionPickerForClosed() {
    closeMessageMenu();
    setInputEmojiOpen(false);
  }

  function cancelLongPress() {
    if (longPressRef.current) {
      clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  }

  function openMessageMenu(message, x, y, trigger = null) {
    const width = 224;
    const height = 420;
    setInputEmojiOpen(false);
    try {
      messageMenuTriggerRef.current =
        trigger ?? document.querySelector(`.msg-row[data-id="${CSS.escape(message.id)}"]`);
    } catch {
      messageMenuTriggerRef.current = trigger ?? null;
    }
    setMessageMenu({
      message,
      emojiOpen: false,
      x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    });
  }

  function startLongPress(event, message) {
    if (event.target?.closest?.("button, a, input, textarea")) return;
    if (!event.touches || event.touches.length !== 1) return;
    cancelLongPress();
    const touch = event.touches[0];
    const x = touch.clientX;
    const y = touch.clientY;
    const trigger = event.currentTarget;
    longPressRef.current = setTimeout(() => {
      longPressRef.current = null;
      openMessageMenu(message, x, y, trigger);
    }, 520);
  }

  async function copyMessageText(message) {
    const text = message.redacted
      ? ""
      : message.msgtype === "m.text"
        ? String(message.text ?? "")
        : preview(previewLabel(message));
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      } catch {
        // Clipboard may be unavailable in an embedded/headless runtime.
      }
    }
  }

  function stageAttachments(fileList) {
    const files = [...(fileList ?? [])].filter(Boolean);
    if (!files.length) return;
    const busy = sending || uploading || queueSending;
    if (busy) {
      setAttachmentNotice("正在发送/上传，请稍候再添加附件");
      return;
    }
    const available = Math.max(0, MAX_ATTACHMENTS - attachments.length);
    if (!available) {
      setAttachmentNotice(`最多添加 ${MAX_ATTACHMENTS} 个附件，已忽略 ${files.length} 个`);
      return;
    }
    const accepted = files.slice(0, available);
    const ignored = files.length - accepted.length;
    const next = accepted.map((file) => ({
      id: `attachment-${(attachmentSeq.current += 1)}`,
      file,
      preview: file.type?.startsWith("image/") ? URL.createObjectURL(file) : null,
      error: null,
    }));
    setAttachments((previous) => [...previous, ...next]);
    setAttachmentNotice(ignored > 0 ? `最多添加 ${MAX_ATTACHMENTS} 个附件，已忽略 ${ignored} 个` : "");
  }

  function removeAttachment(id) {
    if (sending || uploading || queueSending) return;
    setAttachments((previous) => {
      const target = previous.find((item) => item.id === id);
      if (target?.preview) URL.revokeObjectURL(target.preview);
      return previous.filter((item) => item.id !== id);
    });
  }

  function clearAttachments() {
    if (sending || uploading || queueSending) return;
    for (const item of attachments) {
      if (item.preview) URL.revokeObjectURL(item.preview);
    }
    setAttachments([]);
    setAttachmentNotice("");
  }

  function openDraftPreview(item) {
    const images = attachments
      .filter((entry) => entry.preview)
      .map((entry) => ({
        id: entry.id,
        src: entry.preview,
        alt: entry.file.name,
        fileName: entry.file.name,
        caption: "",
      }));
    const index = images.findIndex((entry) => entry.id === item.id);
    if (index >= 0) setImageLightbox({ images, index });
  }

  function onPaste(e) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (!files.length) return;
    e.preventDefault();
    stageAttachments(files);
  }

  function hasDraggedFiles(event) {
    return [...(event.dataTransfer?.types ?? [])].includes("Files");
  }

  function onComposerDragOver(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    setDragOver(true);
  }

  function onComposerDragLeave(event) {
    if (!event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
  }

  function onComposerDrop(event) {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length && !hasDraggedFiles(event)) return;
    event.preventDefault();
    setDragOver(false);
    stageAttachments(files);
  }

  async function submit() {
    const text = value.trim();
    if ((!text && !attachments.length) || sending || uploading || queueSending) return;
    if (attachments.length) {
      setQueueSending(true);
      setAttachmentNotice("");
      let succeeded = 0;
      let failed = 0;
      try {
        for (let index = 0; index < attachments.length; index += 1) {
          const item = attachments[index];
          setUploadProgress({ current: index + 1, total: attachments.length, name: item.file.name });
          const ok = await onUpload(item.file, index === 0 ? text : "");
          if (ok) {
            succeeded += 1;
            setAttachments((previous) => {
              const target = previous.find((entry) => entry.id === item.id);
              if (target?.preview) URL.revokeObjectURL(target.preview);
              return previous.filter((entry) => entry.id !== item.id);
            });
            if (index === 0) {
              updateValue("");
              setMention(null);
              setReplyTarget(null);
              nearBottom.current = true;
            }
          } else {
            failed += 1;
            setAttachments((previous) =>
              previous.map((entry) =>
                entry.id === item.id ? { ...entry, error: "上传失败，可重试" } : entry,
              ),
            );
          }
        }
      } finally {
        setQueueSending(false);
        setUploadProgress(null);
      }
      if (failed > 0) {
        setAttachmentNotice(`已发送 ${succeeded} 个，${failed} 个上传失败，已保留失败附件`);
      }
      if (succeeded > 0) notifyTyping(false);
      return;
    }
    setSendError("");
    const ok = await onSend(text, replyTarget?.id ?? null);
    if (ok) {
      updateValue("");
      setMention(null);
      setReplyTarget(null);
      setSendError("");
      nearBottom.current = true;
    } else {
      setSendError("消息发送失败，草稿已保留，请重试。");
    }
    notifyTyping(false);
  }

  function jumpToMessage(messageId) {
    const el = logRef.current?.querySelector(`[data-id="${CSS.escape(messageId)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.classList.add("focus");
    setTimeout(() => el.classList.remove("focus"), 2500);
  }

  async function sendOtherAnswer(messageId) {
    const text = otherAnswer.trim();
    if (!text || answerSending) return;
    setAnswerSending(true);
    const ok = await onSend(text, messageId);
    setAnswerSending(false);
    if (ok) {
      setOtherAnswerFor(null);
      setOtherAnswer("");
    }
  }

  function onKeyDown(e) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && replyTarget) {
      e.preventDefault();
      setReplyTarget(null);
      return;
    }
    if (candidates.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMention(candidates[mentionIndex] ?? candidates[0]);
        return;
      }
    }
    if (e.key === "Escape" && (mention || candidates.length)) {
      e.preventDefault();
      setMention(null);
      setDismissed(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  async function dismissAllDecisions() {
    if (!onDismissDecisions || decisionBusy) return;
    const ids = decisionTray.dismissIds;
    if (!ids.length) return;
    setDecisionBusy(true);
    try {
      // The batch endpoint accepts up to 200 ids. Submit in order and stop on
      // the first failure: earlier chunks stay dismissed (their responses were
      // merged by App) and the failed/remaining cards stay visible for retry.
      await dismissDecisionChunks(ids, (chunk) => onDismissDecisions(chunk));
    } finally {
      setDecisionBusy(false);
    }
  }

  async function restoreDismissedDecisions() {
    if (!onRestoreDecisions || decisionBusy) return;
    setDecisionBusy(true);
    try {
      await onRestoreDecisions();
    } catch {
      // App notifies; keep local state unchanged on failure.
    } finally {
      setDecisionBusy(false);
    }
  }

  function renderDecisionCard(decision) {
    const message = decision.message;
    const member = memberById.get(message.sender);
    const name = member?.displayName || message.displayName || message.senderName;
    const waitLabel = decisionWaitLabel(message.createdAt, decisionNow);
    const choices =
      decision.kind === "ask_human"
        ? (message.options?.length ? message.options : ["同意", "不同意"]).map((option) => ({
            value: option,
            label: option,
            title: option,
          }))
        : decision.kind === "prose"
          ? decisionChoices(message.text).map((option) => ({
              value: option.key,
              label: option.key === option.text ? option.key : `${option.key} · ${preview(option.text, 32)}`,
              title: option.text,
            }))
          : [];
    return (
      <article className="decision-card" key={message.id}>
        <div className="decision-card-head">
          <span className="decision-agent">{name}</span>
          <span className="decision-kind">
            {decision.kind === "tool"
              ? `工具申请 · ${decision.tool}`
              : decision.kind === "ask_human"
                ? "需要选择"
                : "待确认"}
          </span>
          {waitLabel && <span className="decision-wait">{waitLabel}</span>}
          <span className="decision-time">{timeShort(message.createdAt)}</span>
        </div>
        <p className="decision-summary">
          {decision.kind === "ask_human" ? message.question || message.text : summarizeDecision(message.text)}
        </p>
        <div className="decision-actions">
          {decision.kind === "tool" && (
            <>
              <button
                type="button"
                className="approve-tool"
                onClick={() => onApproveTool(message.sender, decision.tool, undefined, message.id)}
              >
                批准 {decision.tool}
              </button>
              {onDenyTool && (
                <button type="button" className="approve-tool deny" onClick={() => onDenyTool(message)}>
                  拒绝
                </button>
              )}
            </>
          )}
          {decision.kind !== "tool" &&
            choices.map((choice) => (
              <button
                type="button"
                className="approve-tool"
                key={choice.value}
                title={choice.title}
                onClick={() => onSend(choice.value, message.id)}
              >
                {choice.label}
              </button>
            ))}
          {decision.kind === "prose" && choices.length === 0 && (
            <button type="button" className="approve-tool" onClick={() => onSend("确认", message.id)}>
              {/建议|推荐|RECOMMEND/i.test(String(message.text ?? "")) ? "确认（按建议）" : "确认"}
            </button>
          )}
          {decision.kind !== "tool" && (
            <>
              <button
                type="button"
                className="approve-tool ghost"
                onClick={() => {
                  setReplyTarget(message);
                  requestAnimationFrame(() => inputRef.current?.focus());
                }}
              >
                {decision.kind === "prose" && choices.length === 0 ? "有调整…" : "其他…"}
              </button>
              {decision.kind === "ask_human" && (
                <button
                  type="button"
                  className="approve-tool ghost"
                  onClick={() => onSend("不回答", message.id)}
                >
                  不回答
                </button>
              )}
              {onDismissDecision && (
                <button
                  type="button"
                  className="approve-tool ghost"
                  title="忽略此卡片（不发送回复，只对自己隐藏）"
                  onClick={() => onDismissDecision(message.id)}
                >
                  忽略
                </button>
              )}
            </>
          )}
        </div>
        <button type="button" className="decision-source" onClick={() => jumpToMessage(message.id)}>
          查看原文
        </button>
      </article>
    );
  }

  return (
    <section className="chat" style={accent ? { "--room-accent": accent } : undefined}>
      <header className="chat-head">
        <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回会话列表">
          <Icon name="back" />
        </button>
        {room.kind === "dm" ? (
          <button
            type="button"
            className="avatar-btn"
            onClick={() => onProfile(peer ?? human)}
            aria-label={`查看 ${peer?.displayName ?? room.name} 的资料`}
          >
            <Avatar
              name={peer?.name ?? room.name}
              src={peer?.avatarUrl ?? null}
              alt={peer?.displayName || room.name}
              size={40}
            />
          </button>
        ) : (
          <Avatar name={room.name} alt={room.name} group square size={40} />
        )}
        <div className="chat-title">
          <h2>{room.kind === "dm" ? peer?.displayName || room.name : room.name}</h2>
          <p>
            {room.kind === "dm" && peer && !peerIsHuman && (
              <span
                className={`status-dot ${
                  peerAgent?.status === "working"
                    ? "working"
                    : peerAgent?.status === "offline"
                      ? "offline"
                      : "idle"
                }`}
                aria-hidden="true"
              />
            )}
            {subtitle}
          </p>
        </div>
        <div className="chat-head-right">
          <button
            type="button"
            className={`head-action${panelSearchActive ? " on" : ""}`}
            onClick={() => onOpenInRoomSearch?.()}
            title="会话内搜索（Ctrl/Cmd+Shift+F）"
            aria-label="会话内搜索"
            aria-expanded={panelSearchActive}
            aria-controls="right-panel"
            data-panel-search
          >
            <Icon name="search" size={15} />
            <span className="head-action-label">搜索</span>
          </button>
          {panelTabCount > 0 ? (
            <button
              type="button"
              className={`head-action${panelOpen ? " on" : ""}`}
              onClick={() => onTogglePanel?.()}
              title="折叠/展开右侧面板（Ctrl/Cmd+Shift+\\）"
              aria-label="右侧面板"
              aria-expanded={panelOpen}
              aria-controls="right-panel"
              data-panel-toggle
            >
              <Icon name="panel" size={15} />
              <span className="head-action-label">面板</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`head-action${panelActivityActive ? " on" : ""}`}
            onClick={() => onOpenActivityTab?.()}
            title="查看房间里所有 agent 正在做什么"
            aria-label={`Agent 活动${workingCount > 0 ? ` ${workingCount}` : ""}`}
            aria-expanded={panelActivityActive}
            aria-controls="right-panel"
            data-panel-activity
          >
            <Icon name="activity" size={15} />
            <span className="head-action-label">活动{workingCount > 0 ? ` ${workingCount}` : ""}</span>
          </button>
          {workingCount > 0 && onInterruptAgent ? (
            <button
              type="button"
              className="head-action"
              onClick={stopAllActive}
              title="停止所有正在运行的 Agent 轮次（Esc）"
            >
              <Icon name="stop" size={15} />
              <span className="head-action-label">停止</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`head-action${room.paused ? " on" : ""}`}
            onClick={
              room.paused
                ? onResume
                : () => {
                    stopAllActive();
                    onPause();
                  }
            }
            title={room.paused ? "继续让 agent 响应" : "暂停这个会话，并停止当前和排队中的 agent"}
          >
            <Icon name={room.paused ? "play" : "pause"} size={15} />
            <span className="head-action-label">{room.paused ? "继续" : "暂停"}</span>
          </button>
          {room.kind === "group" && (
            <button
              type="button"
              className="head-action"
              onClick={onInvite}
              title="邀请成员"
              aria-label="邀请成员"
            >
              <Icon name="users" size={15} />
              <span className="head-action-label">邀请</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={() => setRoomSettingsOpen(true)}
            title="房间设置"
            aria-label="房间设置"
          >
            <Icon name="settings" size={16} />
          </button>
          {room.kind === "group" ? (
            <button
              type="button"
              className="member-count"
              onClick={onInvite}
              title="查看成员 / 邀请"
              aria-label={`查看 ${room.members.length} 位成员`}
            >
              <Icon name="users" size={15} />
              {room.members.length}
            </button>
          ) : (
            <span className="member-count">
              <Icon name="users" size={15} />
              {room.members.length}
            </span>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={confirmDelete}
            title={room.kind === "dm" ? "隐藏聊天" : canDelete ? "解散群聊" : "退出群聊"}
            aria-label={room.kind === "dm" ? "隐藏聊天" : canDelete ? "解散群聊" : "退出群聊"}
          >
            <Icon name="trash" />
          </button>
        </div>
      </header>

      <div
        className="log"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
        aria-live="polite"
      >
        <div className="thread">
          {jumpNotice ? (
            <div className={`chat-jump-notice ${jumpNotice.tone || "info"}`} role="status">
              <span>{jumpNotice.text}</span>
              {jumpNotice.canRetry && onRetryJump ? (
                <button type="button" className="ghost small" onClick={onRetryJump}>
                  重试
                </button>
              ) : null}
            </div>
          ) : null}
          {hasMore && (
            <div className="load-older">
              <button type="button" className="ghost" disabled={loadingOlder} onClick={onLoadMore}>
                {loadingOlder ? "加载中…" : "加载更早的消息"}
              </button>
            </div>
          )}
          {!messages.length && (
            <div className="chat-intro">
              <Avatar
                name={peer?.name ?? room.name}
                src={room.kind === "dm" ? (peer?.avatarUrl ?? null) : null}
                alt={room.kind === "dm" ? peer?.displayName || room.name : room.name}
                group={room.kind !== "dm"}
                square={room.kind !== "dm"}
                size={54}
              />
              <h3>
                {room.kind === "dm" ? `和 ${peer?.displayName ?? room.name} 的私聊` : `欢迎来到 ${room.name}`}
              </h3>
              <p>
                {room.kind === "dm"
                  ? "直接说话。agent 会读每条消息，自己判断要不要回复；不想回就 PASS。"
                  : `群里 ${agentMembers.length} 个 agent。每条人类消息都会被它们读到，由它们决定是否发言。`}
              </p>
            </div>
          )}

          {messages.map((message, i) => {
            const prev = messages[i - 1];
            const dayBreak = shouldShowDay(prev?.createdAt, message.createdAt);
            const cont = !dayBreak && sameRun(prev, message);
            const member = memberById.get(message.sender);
            const name = member?.displayName || message.displayName || message.senderName;
            const mine = message.sender === human.id;
            const mentionsMe = messageMentionsViewer(message, human);
            const color = mine ? "var(--own)" : colorFor(member?.name ?? message.senderName);
            const parent = message.replyTo ? messageById.get(message.replyTo) : null;
            const reactionList = reactions?.[message.id] ?? [];
            const reactionCounts = reactionList.reduce((map, item) => {
              map.set(item.key, (map.get(item.key) ?? 0) + 1);
              return map;
            }, new Map());
            const answer =
              messages.find((item) => item.sender === human.id && item.replyTo === message.id) ?? null;
            const decision = decisionState(message);
            const decisionByName = decision
              ? memberById.get(decision.by)?.displayName || decision.by || ""
              : "";
            const systemNotice = message.kind === "system" || Boolean(message.systemEvent);

            if (systemNotice) {
              return (
                <div key={message.id} data-id={message.id}>
                  {dayBreak && <div className="day">{dayLabel(message.createdAt)}</div>}
                  <div className="system-notice" role="status" aria-label="系统通知">
                    <span className="system-notice-badge">系统通知</span>
                    <span className="system-notice-text">
                      {message.redacted ? "该通知已撤回" : message.text}
                    </span>
                    <span className="system-notice-time">{timeShort(message.createdAt)}</span>
                    {onOpenMessageDetail ? (
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => onOpenMessageDetail(message)}
                      >
                        详情
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            }

            return (
              <div key={message.id}>
                {dayBreak && <div className="day">{dayLabel(message.createdAt)}</div>}
                <div
                  className={`msg-row${mine ? " mine" : ""}${cont ? " cont" : ""}${mentionsMe ? " mention-me" : ""}`}
                  data-id={message.id}
                  data-mentions-me={mentionsMe ? "true" : undefined}
                  tabIndex={0}
                  role="group"
                  aria-label={`${name} 的消息`}
                  aria-keyshortcuts="Shift+F10 ContextMenu"
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                      event.preventDefault();
                      cancelLongPress();
                      const rect = event.currentTarget.getBoundingClientRect();
                      openMessageMenu(
                        message,
                        rect.left + 24,
                        Math.min(rect.bottom - 8, rect.top + 24),
                        event.currentTarget,
                      );
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    cancelLongPress();
                    openMessageMenu(message, event.clientX, event.clientY, event.currentTarget);
                  }}
                  onTouchStart={(event) => startLongPress(event, message)}
                  onTouchMove={cancelLongPress}
                  onTouchEnd={cancelLongPress}
                  onTouchCancel={cancelLongPress}
                >
                  <div className="avatar-slot">
                    {!cont && (
                      <button
                        type="button"
                        className="avatar-btn"
                        onClick={() => onProfile(message.sender)}
                        aria-label={`查看 ${name} 的资料`}
                      >
                        <Avatar
                          name={name}
                          src={message.avatarUrl || member?.avatarUrl || null}
                          alt={name}
                          size={34}
                        />
                      </button>
                    )}
                  </div>
                  <div className="msg-body">
                    {!cont && (
                      <div className="msg-meta">
                        {!mine && (
                          <span className="msg-name" style={{ color }}>
                            <span
                              className={`status-dot ${
                                presenceOf(member) === "online"
                                  ? "idle"
                                  : presenceOf(member) === "away"
                                    ? "working"
                                    : "offline"
                              }`}
                              title={`presence: ${presenceOf(member)}`}
                            />
                            {name}
                          </span>
                        )}
                        <span className="msg-time">{timeShort(message.createdAt)}</span>
                        {onOpenMessageDetail ? (
                          <button
                            type="button"
                            className="msg-detail-btn"
                            onClick={(event) => {
                              event.stopPropagation();
                              onOpenMessageDetail(message);
                            }}
                            aria-label="查看消息详情"
                            title="查看消息详情"
                          >
                            详情
                          </button>
                        ) : null}
                        {mentionsMe ? <span className="mention-me-badge">提到了你</span> : null}
                        {message.edited && <span className="msg-edited">已编辑</span>}
                        {message.delivery?.total > 0 && (
                          <span
                            className="msg-delivery"
                            title={Object.entries(message.delivery.statuses)
                              .map(([id, status]) => `${memberById.get(id)?.displayName || id}: ${status}`)
                              .join("\n")}
                          >
                            已读 {message.delivery.read}/{message.delivery.total}
                          </span>
                        )}
                        {message.delivery?.targeted?.total > 0 && (
                          <span
                            className="msg-delivery"
                            title={Object.entries(message.delivery.targeted.statuses)
                              .map(([id, status]) => `${memberById.get(id)?.displayName || id}: ${status}`)
                              .join("\n")}
                          >
                            @ 已读 {message.delivery.targeted.read}/{message.delivery.targeted.total}
                          </span>
                        )}
                      </div>
                    )}
                    {message.replyTo && (
                      <div className="reply-quote">
                        {parent
                          ? `${parent.displayName || parent.senderName}：${preview(previewLabel(parent))}`
                          : "回复一条更早的消息"}
                      </div>
                    )}
                    <div
                      className={`bubble${mine ? " mine" : ""}${["m.image", "m.audio", "m.video"].includes(message.msgtype) ? " media" : ""}`}
                    >
                      {renderContent(
                        message,
                        mentionsMe ? viewerMentionPattern : null,
                        (image) => {
                          setInputEmojiOpen(false);
                          setMessageMenu(null);
                          const index = imageGallery.findIndex((item) => item.id === image.id);
                          setImageLightbox(
                            index >= 0 ? { images: imageGallery, index } : { images: [image], index: 0 },
                          );
                        },
                        onOpenFilePreview,
                      )}
                    </div>
                    {decision && (
                      <div
                        className={`decision-badge decision-badge-${decision.state}`}
                        data-decision-state={decision.state}
                      >
                        {decision.state === "invalidated" ? (
                          <>
                            <span>
                              已失效
                              {decision.basis ? ` · ${decisionBasisLabel(decision.basis)}` : ""}
                              {decision.reason ? ` · ${decision.reason}` : ""}
                              {decisionByName ? `（${decisionByName}）` : ""}
                            </span>
                            {onRestoreDecisionInvalidation && (
                              <button
                                type="button"
                                className="decision-restore-btn"
                                onClick={() => onRestoreDecisionInvalidation(message.id)}
                              >
                                恢复
                              </button>
                            )}
                          </>
                        ) : (
                          <span>已由 {decisionByName || "他人"} 回答</span>
                        )}
                      </div>
                    )}
                    {message.taskId && onOpenTask ? (
                      <button
                        type="button"
                        className="chat-task-card"
                        onClick={() => onOpenTask(message.taskId)}
                      >
                        <span className="badge">任务</span>
                        <span>{message.taskId}</span>
                        <span className="muted">打开工作项</span>
                      </button>
                    ) : null}
                    {reactionCounts.size > 0 && (
                      <div className="reaction-row">
                        {[...reactionCounts.entries()].map(([key, count]) => {
                          const own = reactionList.find(
                            (item) => item.key === key && item.sender === human.id,
                          );
                          const canToggle = own ? Boolean(onUnreact) : Boolean(onReact);
                          return canToggle ? (
                            <button
                              type="button"
                              className={`reaction-chip${own ? " own" : ""}`}
                              key={key}
                              title={own ? "点击撤销自己的 reaction" : "添加同样的 reaction"}
                              onClick={() => (own ? onUnreact(own.id) : onReact(message.id, key))}
                            >
                              {key} {count}
                            </button>
                          ) : (
                            <span className="reaction-chip" key={key}>
                              {key} {count}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    {!mine && !decision && message.intent === "room_request" && message.room && (
                      <div className="approval-actions">
                        <button type="button" className="approve-tool" onClick={() => onApproveRoom(message)}>
                          {message.room.kind === "dm"
                            ? "创建私聊（人类可见）"
                            : `创建群「${message.room.name}」`}
                        </button>
                        {onDenyRoom && (
                          <button
                            type="button"
                            className="approve-tool deny"
                            onClick={() => onDenyRoom(message)}
                          >
                            拒绝
                          </button>
                        )}
                      </div>
                    )}
                    {!mine &&
                      !decision &&
                      message.intent === "tool_request" &&
                      agentsById.get(message.sender)?.toolsMode !== "full" &&
                      !(agentsById.get(message.sender)?.approvedTools ?? []).includes(
                        message.tool ?? toolFromRequest(message.text),
                      ) && (
                        <div className="approval-actions">
                          <button
                            type="button"
                            className="approve-tool"
                            onClick={() =>
                              onApproveTool(
                                message.sender,
                                message.tool ?? toolFromRequest(message.text),
                                undefined,
                                message.id,
                              )
                            }
                          >
                            批准 {message.tool ?? toolFromRequest(message.text)}（只开这个工具）
                          </button>
                          {onDenyTool && (
                            <button
                              type="button"
                              className="approve-tool deny"
                              onClick={() => onDenyTool(message)}
                            >
                              拒绝
                            </button>
                          )}
                        </div>
                      )}
                    {!mine && !decision && message.intent === "ask_human" && (
                      <>
                        {answer ? (
                          <div className="approval-answered">已回复：{answer.text}</div>
                        ) : (
                          <div className="approval-actions">
                            {(message.options ?? []).map((option) => (
                              <button
                                key={option}
                                type="button"
                                className="approve-tool"
                                onClick={() => onSend(option, message.id)}
                              >
                                {option}
                              </button>
                            ))}
                            <button
                              type="button"
                              className="approve-tool ghost"
                              onClick={() => {
                                setOtherAnswerFor(message.id);
                                setOtherAnswer("");
                              }}
                            >
                              其他…
                            </button>
                            <button
                              type="button"
                              className="approve-tool deny"
                              onClick={() => onSend("不回答", message.id)}
                            >
                              不回答
                            </button>
                          </div>
                        )}
                        {otherAnswerFor === message.id && !answer && (
                          <div className="other-answer">
                            <input
                              autoFocus
                              value={otherAnswer}
                              onChange={(e) => setOtherAnswer(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  sendOtherAnswer(message.id);
                                }
                                if (e.key === "Escape") setOtherAnswerFor(null);
                              }}
                              placeholder="输入你的回答…"
                              aria-label="其他回答"
                            />
                            <button
                              type="button"
                              className="approve-tool"
                              disabled={!otherAnswer.trim() || answerSending}
                              onClick={() => sendOtherAnswer(message.id)}
                            >
                              发送
                            </button>
                            <button
                              type="button"
                              className="approve-tool ghost"
                              onClick={() => setOtherAnswerFor(null)}
                            >
                              取消
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {liveAgents.map((item) => {
            const member = memberById.get(item.agentId);
            const name = member?.displayName || String(item.agentId).replace(/^@/, "").split(":")[0];
            const lastTool = item.tools?.at(-1);
            const detail = lastTool?.input?.file_path || lastTool?.input?.command || "";
            return (
              <div className="msg-row live-row" key={item.agentId}>
                <div className="avatar-slot">
                  <Avatar
                    name={member?.name ?? name}
                    src={member?.avatarUrl ?? null}
                    alt={member?.displayName || name}
                    size={34}
                  />
                </div>
                <div className="msg-body">
                  <div className="msg-meta">
                    <span className="msg-name" style={{ color: colorFor(member?.name ?? name) }}>
                      {name}
                    </span>
                    <span className="msg-time">{item.doneAt ? "刚输出" : "实时"}</span>
                  </div>
                  {item.text ? (
                    <div className="bubble live-bubble">
                      {formatLiveText(item.text)}
                      <span className="live-cursor" aria-hidden="true" />
                    </div>
                  ) : null}
                  {lastTool ? (
                    <div className="live-tools">
                      正在使用 {lastTool.name}
                      {detail ? ` · ${String(detail).slice(0, 90)}` : ""}
                    </div>
                  ) : !item.text ? (
                    <div className="live-tools">{item.active ? "正在思考…" : "刚输出"}</div>
                  ) : null}
                  {lastTool?.output ? (
                    <pre className="live-tool-output">{String(lastTool.output).slice(0, 1200)}</pre>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {room?.kind === "dm" && room?.closedAt ? (
        <div className="pause-banner dm-supervision-banner">
          <span>私聊已终止：历史记录只读，双方不能再发送消息。</span>
        </div>
      ) : null}
      {room?.kind === "dm" &&
      !room?.closedAt &&
      Object.values(room?.dmStates ?? {}).some((entry) => entry?.state === "paused") ? (
        <div className="pause-banner dm-supervision-banner">
          <span>私聊已被 owner 暂停：双方暂时不能发送消息。</span>
        </div>
      ) : null}
      {room?.kind === "dm" &&
      !room?.closedAt &&
      !room?.paused &&
      (room?.members ?? []).some((member) => member.kind === "agent") ? (
        <div className="pause-banner dm-supervision-banner">
          <span>私聊 · 本会话受 agent owner 监督，可被暂停或终止。</span>
        </div>
      ) : null}
      {room?.paused && room?.kind !== "dm" && (
        <div className="pause-banner">
          <span>群聊已暂停：agent 不会响应新消息。</span>
          <button type="button" className="primary small" onClick={onResume}>
            继续
          </button>
        </div>
      )}

      {room?.activity?.bounded && (
        <div className="budget-banner">
          <span>
            讨论已达上限：{room.activity.bounded.reason}（runs {room.activity.agentRuns} / msgs{" "}
            {room.activity.agentMessages}）
          </span>
          <button type="button" className="primary small" onClick={() => onSend("继续")}>
            继续
          </button>
        </div>
      )}

      <footer
        className={`composer${dragOver ? " drag-over" : ""}`}
        onDragOver={onComposerDragOver}
        onDragLeave={onComposerDragLeave}
        onDrop={onComposerDrop}
      >
        {decisionTray.active.length > 0 ? (
          <section
            className="decision-tray"
            aria-label="待决策事项"
            data-decision-active={decisionTray.active.length}
          >
            <div className="decision-tray-head">
              <div className="decision-tray-title">
                <strong>需要你决定</strong>
                <span className="decision-count">{decisionTray.active.length} 项</span>
              </div>
              <div className="decision-tray-actions">
                {decisionTray.dismissIds.length > 0 && onDismissDecisions && (
                  <button
                    type="button"
                    className="ghost small"
                    data-testid="decision-dismiss-all"
                    disabled={decisionBusy}
                    onClick={dismissAllDecisions}
                  >
                    全部忽略
                  </button>
                )}
                {dismissedRelevant.length > 0 && onRestoreDecisions && (
                  <button
                    type="button"
                    className="ghost small"
                    data-testid="decision-restore"
                    disabled={decisionBusy}
                    onClick={restoreDismissedDecisions}
                  >
                    恢复已忽略（{dismissedRelevant.length}）
                  </button>
                )}
              </div>
            </div>
            <div className="decision-list">
              {(trayExpanded ? decisionTray.active : decisionTray.visibleActive).map((decision) =>
                renderDecisionCard(decision),
              )}
              {decisionTray.hiddenTotal > 0 && (
                <button
                  type="button"
                  className="decision-fold-toggle"
                  data-testid="decision-fold-toggle"
                  aria-expanded={trayExpanded}
                  onClick={() => setTrayExpanded((value) => !value)}
                >
                  {trayExpanded ? "收起" : `还有 ${decisionTray.hiddenTotal} 项`}
                </button>
              )}
            </div>
          </section>
        ) : dismissedRelevant.length > 0 ? (
          <div className="decision-dismissed-bar">
            <span>已忽略 {dismissedRelevant.length} 项</span>
            {onRestoreDecisions && (
              <>
                <span aria-hidden="true"> · </span>
                <button
                  type="button"
                  className="decision-restore-link"
                  data-testid="decision-restore"
                  disabled={decisionBusy}
                  onClick={restoreDismissedDecisions}
                >
                  恢复
                </button>
              </>
            )}
          </div>
        ) : null}
        {(floorAgent || thinkingMembers.length > 0 || queuedMembers.length > 0) && (
          <div className="thinking" aria-live="polite">
            <span className="thinking-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {thinkingDetails.length > 0 && (
              <span className="thinking-detail">
                {thinkingDetails.map(({ member, tool }) => (
                  <span key={member.id}>
                    {member.displayName || member.name}
                    {tool
                      ? ` 正在使用 ${agentToolLabel(tool.name)}${
                          agentToolDetail(tool) ? ` · ${agentToolDetail(tool)}` : ""
                        }`
                      : " 正在思考"}
                  </span>
                ))}
              </span>
            )}
            {floorAgent && queuedMembers.length > 0 && <span className="thinking-sep">·</span>}
            {queuedMembers.length > 0 && (
              <span className="thinking-queued">
                {queuedMembers.map((m) => m.displayName || m.name).join("、")} 排队中
              </span>
            )}
            {floorAgent && onPause && (
              <button
                type="button"
                className="ghost small thinking-stop"
                onClick={async () => {
                  if (stopping) return;
                  setStopping(true);
                  try {
                    await onPause();
                  } finally {
                    setStopping(false);
                  }
                }}
                disabled={stopping}
                title="暂停整个群聊，停止当前和排队中的 agent"
              >
                {stopping ? "停止中…" : "全部停止"}
              </button>
            )}
          </div>
        )}

        {sendError ? (
          <div className="inline-error" role="alert">
            <span className="inline-error-title">发送失败</span>
            <span>{sendError}</span>
            <button type="button" className="ghost small" onClick={submit}>
              重试
            </button>
          </div>
        ) : null}
        {(uploading || queueSending) && (
          <div className="thinking upload" aria-live="polite">
            <span className="thinking-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {uploadProgress
              ? `正在上传 ${uploadProgress.current}/${uploadProgress.total}：${uploadProgress.name}…`
              : "正在上传文件…"}
          </div>
        )}

        {replyTarget && (
          <div className="reply-draft">
            <span>
              回复 {replyTarget.displayName || replyTarget.senderName}：{preview(previewLabel(replyTarget))}
            </span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setReplyTarget(null)}
              aria-label="取消回复"
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        )}

        {attachments.length > 0 && (
          <div className="attachment-drafts">
            <div className="attachment-draft-head">
              <span>
                附件 {attachments.length}/{MAX_ATTACHMENTS}
              </span>
              {uploadProgress ? (
                <span className="attachment-progress">
                  正在上传 {uploadProgress.current}/{uploadProgress.total}…
                </span>
              ) : null}
              <button
                type="button"
                className="ghost small attachment-clear"
                onClick={clearAttachments}
                disabled={sending || uploading || queueSending}
                aria-label="清空附件"
              >
                清空
              </button>
            </div>
            <div className="attachment-draft-list">
              {attachments.map((item) => (
                <div
                  className={`attachment-draft${item.error ? " failed" : ""}`}
                  key={item.id}
                  data-attachment-id={item.id}
                >
                  {item.preview ? (
                    <button
                      type="button"
                      className="attachment-thumb"
                      onClick={() => openDraftPreview(item)}
                      aria-label={`预览图片 ${item.file.name}`}
                      title="点击预览"
                    >
                      <img src={item.preview} alt={item.file.name} />
                    </button>
                  ) : (
                    <span className="attachment-file-icon">
                      <Icon name="paperclip" size={16} />
                    </span>
                  )}
                  <span className="attachment-name">{item.file.name}</span>
                  <span className="attachment-size">{formatSize(item.file.size)}</span>
                  {item.error ? <span className="attachment-error">{item.error}</span> : null}
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => removeAttachment(item.id)}
                    disabled={sending || uploading || queueSending}
                    aria-label={`移除附件 ${item.file.name}`}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        {attachmentNotice ? (
          <div className="attachment-notice" role="status">
            {attachmentNotice}
          </div>
        ) : null}

        <div className="input-wrap">
          {candidates.length > 0 && (
            <div className="mention-menu" role="listbox" aria-label="提及成员">
              {candidates.map((member, i) => (
                <button
                  type="button"
                  key={member.id}
                  role="option"
                  aria-selected={i === mentionIndex}
                  className={i === mentionIndex ? "active" : ""}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertMention(member)}
                >
                  <span className="mention-at">@</span>
                  <span className="mention-name">
                    {member.kind === "mention-all"
                      ? "all"
                      : mentionTokenFor(member, members).replace(/^@/, "")}
                  </span>
                  <span className="mention-display">
                    {member.kind === "mention-all"
                      ? "全员 · 通知所有成员"
                      : member.kind === "human"
                        ? `${member.displayName} · 人类`
                        : member.displayName}
                  </span>
                </button>
              ))}
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            hidden
            multiple
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              stageAttachments(files);
            }}
          />
          <span className="emoji-picker-anchor input-emoji-anchor" data-emoji-picker>
            <button
              type="button"
              className="attach"
              onClick={() => {
                setMessageMenu(null);
                setInputEmojiOpen((open) => !open);
              }}
              disabled={sending || uploading || queueSending}
              title="插入表情"
              aria-label="插入表情"
              aria-expanded={inputEmojiOpen}
            >
              <span aria-hidden="true">☺</span>
            </button>
            {inputEmojiOpen && (
              <div className="emoji-picker input-emoji-picker" role="dialog" aria-label="插入表情">
                <div className="emoji-picker-title">插入表情</div>
                <div className="emoji-grid">
                  {CHAT_EMOJIS.map((emoji) => (
                    <button
                      type="button"
                      key={emoji}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => insertEmoji(emoji)}
                      aria-label={`插入表情 ${emoji}`}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </span>
          <button
            type="button"
            className="attach"
            onClick={() => fileRef.current?.click()}
            disabled={sending || uploading || queueSending}
            title="发送图片或文件（可多选/粘贴/拖拽，最多 9 个）"
            aria-label="发送图片或文件"
          >
            <Icon name="paperclip" size={18} />
          </button>
          <textarea
            ref={inputRef}
            name="message"
            autoComplete="off"
            value={value}
            rows={1}
            placeholder={`发消息${room.kind === "dm" ? "" : "，用 @ 提及 agent 或 @all 全员"}`}
            aria-label="消息"
            onChange={onInput}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onBlur={() => {
              setTimeout(() => setMention(null), 120);
              notifyTyping(false);
            }}
          />
          <button
            type="button"
            className="send"
            disabled={(!value.trim() && !attachments.length) || sending || uploading || queueSending}
            onClick={submit}
            aria-label="发送"
            title="发送"
          >
            <Icon name="send" size={19} />
          </button>
        </div>
        <p className="hint">{uploadHint(uploadMaxMb)}</p>
      </footer>

      {messageMenu && menuMessage ? (
        <div
          className="msg-ctx-menu"
          ref={messageMenuRef}
          data-msg-menu
          role="menu"
          aria-label="消息菜单"
          style={{ left: messageMenu.x, top: messageMenu.y }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {menuCopyable ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMessageMenu();
                void copyMessageText(menuMessage);
              }}
            >
              复制文本
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              closeMessageMenu();
              setReplyTarget(menuMessage);
              requestAnimationFrame(() => inputRef.current?.focus());
            }}
          >
            回复
          </button>
          {onReact ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMessageMenu();
                  if (menuLiked && onUnreact && menuOwnLike) onUnreact(menuOwnLike.id);
                  else onReact(menuMessage.id, "👍");
                }}
              >
                {menuLiked ? "取消赞" : "点赞"}
              </button>
              <button
                type="button"
                role="menuitem"
                aria-expanded={Boolean(messageMenu.emojiOpen)}
                onClick={() =>
                  setMessageMenu((previous) =>
                    previous ? { ...previous, emojiOpen: !previous.emojiOpen } : previous,
                  )
                }
              >
                表情回应…
              </button>
              {messageMenu.emojiOpen ? (
                <div className="msg-ctx-emoji" role="group" aria-label="选择表情回应">
                  {CHAT_EMOJIS.map((emoji) => (
                    <button
                      type="button"
                      key={emoji}
                      className={
                        menuReactions.some((item) => item.key === emoji && item.sender === human.id)
                          ? "active"
                          : ""
                      }
                      aria-label={`添加表情 ${emoji}`}
                      onClick={() => pickReaction(menuMessage.id, emoji)}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              ) : null}
            </>
          ) : null}
          {onOpenThread ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMessageMenu(false);
                onOpenThread(menuMessage);
              }}
            >
              讨论{menuThreadCount > 0 ? ` ${menuThreadCount}` : ""}
              {menuThreadUnread > 0 ? ` · 新 ${menuThreadUnread}` : ""}
            </button>
          ) : null}
          {onOpenMessageDetail ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMessageMenu();
                onOpenMessageDetail(menuMessage);
              }}
            >
              查看详情
            </button>
          ) : null}
          {onCopyLink ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMessageMenu();
                onCopyLink(menuMessage);
              }}
            >
              复制链接
            </button>
          ) : null}
          {menuMessage.turnId ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMessageMenu();
                setTraceTurnId(menuMessage.turnId);
              }}
            >
              查看过程
            </button>
          ) : null}
          {menuMine && !menuMessage.redacted && onEditMessage && menuMessage.msgtype === "m.text" ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMessageMenu();
                const next = window.prompt("编辑消息", menuMessage.text ?? "");
                if (next != null && next.trim() && next.trim() !== menuMessage.text) {
                  onEditMessage(menuMessage.id, next.trim());
                }
              }}
            >
              编辑
            </button>
          ) : null}
          {menuMine && !menuMessage.redacted && onDeleteMessage ? (
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={() => {
                closeMessageMenu();
                if (window.confirm("撤回这条消息？撤回后所有成员都看不到原文，且无法恢复。"))
                  onDeleteMessage(menuMessage.id);
              }}
            >
              撤回
            </button>
          ) : null}
        </div>
      ) : null}
      {imageLightbox?.images?.length ? (
        <ImageLightbox
          images={imageLightbox.images}
          index={imageLightbox.index}
          onClose={() => setImageLightbox(null)}
          onNavigate={(delta) =>
            setImageLightbox((state) => {
              if (!state?.images?.length) return state;
              const count = state.images.length;
              return { ...state, index: (state.index + delta + count) % count };
            })
          }
        />
      ) : null}
      {roomSettingsOpen && (
        <RoomSettingsModal room={room} onClose={closeRoomSettings} onSaved={onRoomSaved} />
      )}
      {traceTurnId && <TurnTraceModal turnId={traceTurnId} onClose={() => setTraceTurnId(null)} />}
    </section>
  );
}
