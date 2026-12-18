import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Avatar from "./Avatar";
import Icon from "./Icon";
import MarkdownText from "./Markdown";
import RoomSettingsModal from "./RoomSettingsModal";
import TurnTraceModal from "./TurnTraceModal";
import { colorFor, dayLabel, preview, sameRun, shouldShowDay, timeShort } from "../format";
import { runtimeLabel } from "../runtime";
import { decisionChoices, looksLikeDecision } from "../lib/decisions";
import { formatLiveText } from "../lib/live-text";

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mediaSrc(url) {
  return `/api/media?uri=${encodeURIComponent(url)}`;
}

function toolLabel(name) {
  return (
    {
      command_execution: "命令",
      file_change: "写文件",
      mcp_tool_call: "MCP 工具",
      web_search: "搜索",
      tool_use: "工具",
    }[name] ?? name
  );
}

function toolDetail(tool) {
  const input = tool?.input ?? {};
  const detail =
    input.file_path || input.path || input.command || input.changes?.[0]?.path || input.query || "";
  return String(detail ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 90);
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

function renderContent(message, pattern) {
  const fileName = message.fileInfo?.name || message.text || "文件";
  if (message.redacted) return <span className="msg-redacted">消息已撤回</span>;
  const caption = message.text && message.text !== fileName ? message.text : "";
  if (message.msgtype === "m.image" && message.url) {
    const width = message.fileInfo?.w;
    const height = message.fileInfo?.h;
    return (
      <div className="media-message">
        <img
          className="media-img"
          src={mediaSrc(message.url)}
          alt={caption || fileName || "图片"}
          width={width || undefined}
          height={height || undefined}
          loading="lazy"
        />
        {caption && <div className="media-caption">{caption}</div>}
      </div>
    );
  }
  if (message.msgtype === "m.file" && message.url) {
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
  onEditMessage,
  onDeleteMessage,
  onCopyLink,
  sending,
  uploading,
  focusId,
  onSend,
  onTyping,
  onUpload,
  onPause,
  onResume,
  onInterruptAgent,
  onInvite,
  onApproveTool,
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
  const [value, setValue] = useState("");
  const [replyTarget, setReplyTarget] = useState(null);
  const [mention, setMention] = useState(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [attachment, setAttachment] = useState(null);
  const [otherAnswerFor, setOtherAnswerFor] = useState(null);
  const [otherAnswer, setOtherAnswer] = useState("");
  const [answerSending, setAnswerSending] = useState(false);
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  const [traceTurnId, setTraceTurnId] = useState(null);
  const closeRoomSettings = useCallback(() => setRoomSettingsOpen(false), []);
  const logRef = useRef(null);
  const inputRef = useRef(null);
  const fileRef = useRef(null);
  const nearBottom = useRef(true);
  const typingTimer = useRef(null);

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
  const floorMember = activity?.floor ? memberById.get(activity.floor) : null;
  // A human can hold the floor after an interrupt; that is not "thinking".
  const floorAgent = floorMember?.kind === "agent" ? floorMember : null;
  const queuedMembers = (activity?.queued ?? [])
    .map((id) => memberById.get(id))
    .filter((member) => member?.kind === "agent");
  // Bus mode has no floor: parallel agents show up as thinking/working states.
  const thinkingMembers = Object.entries(activity?.states ?? {})
    .filter(
      ([id, state]) =>
        (state === "thinking" || state === "working") && id !== activity?.floor && memberById.has(id),
    )
    .map(([id]) => memberById.get(id));
  const pendingDecisions = useMemo(() => {
    const answerFor = (message) =>
      messages.find((item) => item.sender === human.id && item.replyTo === message.id);
    const proseWindowStart = (messages.at(-1)?.createdAt ?? 0) - 60 * 60_000;
    const pending = [];
    for (const message of messages) {
      if (message.sender === human.id) continue;
      if (answerFor(message)) continue;
      if (message.intent === "ask_human") {
        pending.push({ kind: "ask_human", message });
        continue;
      }
      if (message.intent === "tool_request") {
        const tool = message.tool ?? toolFromRequest(message.text);
        const agent = agentsById.get(message.sender);
        // Full mode already exposes the tool list; old REQUEST_TOOL messages
        // are historical, not pending.
        if (agent?.toolsMode !== "full" && !(agent?.approvedTools ?? []).includes(tool)) {
          pending.push({ kind: "tool", message, tool });
        }
        continue;
      }
      if (message.intent === "room_request") continue;
      // Prose decisions cannot be answered by replyTo reliably; bound them to
      // the recent window so old status reports do not keep asking.
      if ((message.createdAt ?? 0) < proseWindowStart) continue;
      if (/^(继续中|状态如下|已生效|已完成|现状)/.test(String(message.text ?? "").trim())) {
        continue;
      }
      // A question addressed only to another agent (usually the room leader)
      // is that agent's call, not a human decision. Don't ask the human to
      // approve it again after the leader already answered.
      const mentionIds = message.mentions ?? [];
      const addressedToHuman = mentionIds.includes(human.id);
      const addressedToAgent = mentionIds.some((id) => id !== human.id && agentsById.has(id));
      if (addressedToAgent && !addressedToHuman) continue;
      if (looksLikeDecision(message.text)) {
        pending.push({ kind: "prose", message });
      }
    }
    return pending;
  }, [messages, human.id, agentsById]);
  const mentionPattern = useMemo(() => {
    const names = members
      .flatMap((m) => [m.name, m.displayName, m.role === "generic" ? null : m.role])
      .filter(Boolean)
      .map(escapeRegExp)
      .sort((a, b) => b.length - a.length);
    if (room?.kind !== "dm") names.unshift("all");
    return names.length ? new RegExp(`@(?:${names.join("|")})`, "gu") : null;
  }, [members, room?.kind]);
  const agentMembers = useMemo(() => members.filter((m) => m.kind === "agent"), [members]);
  const mentionMembers = useMemo(
    () => members.filter((m) => m.kind === "agent" || (m.kind === "human" && m.id !== human.id)),
    [members, human.id],
  );
  const liveAgents = Object.values(live ?? {}).filter((item) => {
    if (item.roomId !== room?.id || (!item.text && !item.tools?.length)) return false;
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
  const agentOverview = useMemo(
    () =>
      members
        .filter((member) => member.kind === "agent")
        .map((member) => {
          const liveItem = liveByAgent.get(member.id);
          const tool = liveItem?.tools?.at(-1) ?? null;
          const state = activity?.states?.[member.id] ?? (liveItem?.active ? "working" : "idle");
          const lastMessage = [...messages].reverse().find((message) => message.sender === member.id);
          return { member, state, tool, text: liveItem?.text ?? "", lastMessage };
        }),
    [members, activity, liveByAgent, messages],
  );

  function stopAllActive() {
    if (!onInterruptAgent) return;
    for (const row of agentOverview) {
      if (row.state === "thinking" || row.state === "working") onInterruptAgent(row.member.id);
    }
  }
  const workingCount = agentOverview.filter(
    (item) => item.state === "thinking" || item.state === "working",
  ).length;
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
  }, [focusId, lastId]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 150) + "px";
  }, [value]);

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

  function onInput(e) {
    const next = e.target.value;
    setValue(next);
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
    const next = `${before}${pad}@${member.name} ${value.slice(caret)}`;
    setValue(next);
    setMention(null);
    setDismissed(true);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = (before + pad + `@${member.name} `).length;
      el.setSelectionRange(pos, pos);
    });
  }

  function stageAttachment(file) {
    if (!file) return;
    if (attachment?.preview) URL.revokeObjectURL(attachment.preview);
    const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    setAttachment({ file, preview });
  }

  function clearAttachment() {
    if (attachment?.preview) URL.revokeObjectURL(attachment.preview);
    setAttachment(null);
  }

  function onPaste(e) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (!file) continue;
      e.preventDefault();
      stageAttachment(file);
      return;
    }
  }

  async function submit() {
    const text = value.trim();
    if ((!text && !attachment) || sending || uploading) return;
    if (attachment) {
      const ok = await onUpload(attachment.file, text);
      if (ok) {
        clearAttachment();
        setValue("");
        setMention(null);
        setReplyTarget(null);
        nearBottom.current = true;
      }
      return;
    }
    const ok = await onSend(text, replyTarget?.id ?? null);
    if (ok) {
      setValue("");
      setMention(null);
      setReplyTarget(null);
      nearBottom.current = true;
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
    if (e.key === "Escape") {
      setMention(null);
      setDismissed(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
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
            <Avatar name={peer?.name ?? room.name} size={40} />
          </button>
        ) : (
          <Avatar name={room.name} group square size={40} />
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
            className={`head-action${activityOpen ? " on" : ""}`}
            onClick={() => setActivityOpen((open) => !open)}
            title="查看房间里所有 agent 正在做什么"
            aria-expanded={activityOpen}
          >
            <Icon name="activity" size={15} />
            <span className="head-action-label">活动{workingCount > 0 ? ` ${workingCount}` : ""}</span>
          </button>
          {workingCount > 0 && onInterruptAgent ? (
            <button
              type="button"
              className="head-action"
              onClick={stopAllActive}
              title="停止所有正在运行的 agent turn"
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

      {activityOpen && (
        <section className="agent-activity-panel" aria-label="Agent 活动">
          <header className="agent-activity-head">
            <strong>Agent 活动</strong>
            <span>{workingCount > 0 ? `${workingCount} 个在跑` : "全部空闲"}</span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setActivityOpen(false)}
              aria-label="关闭活动面板"
            >
              <Icon name="close" size={15} />
            </button>
          </header>
          <div className="agent-activity-list">
            {agentOverview.map(({ member, state, tool, text, lastMessage }) => {
              const active = state === "thinking" || state === "working";
              return (
                <div className="agent-activity-row" key={member.id}>
                  <Avatar name={member.name} size={26} />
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
                          title="停止该 agent 当前 turn"
                        >
                          停止
                        </button>
                      )}
                    </div>
                    <div className="agent-activity-detail">
                      {tool
                        ? `正在使用 ${toolLabel(tool.name)}${toolDetail(tool) ? ` · ${toolDetail(tool)}` : ""}`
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
        </section>
      )}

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
            const color = mine ? "var(--own)" : colorFor(member?.name ?? message.senderName);
            const parent = message.replyTo ? messageById.get(message.replyTo) : null;
            const reactionList = reactions?.[message.id] ?? [];
            const reactionCounts = reactionList.reduce((map, item) => {
              map.set(item.key, (map.get(item.key) ?? 0) + 1);
              return map;
            }, new Map());
            const myReaction = reactionList.find((item) => item.sender === human.id && item.key === "👍");
            const liked = Boolean(myReaction);
            const threadCount = threadCounts?.[message.id] ?? 0;
            const threadNew = threadUnread?.[message.id] ?? 0;
            const answer =
              messages.find((item) => item.sender === human.id && item.replyTo === message.id) ?? null;

            return (
              <div key={message.id}>
                {dayBreak && <div className="day">{dayLabel(message.createdAt)}</div>}
                <div className={`msg-row${mine ? " mine" : ""}${cont ? " cont" : ""}`} data-id={message.id}>
                  <div className="avatar-slot">
                    {!cont && (
                      <button
                        type="button"
                        className="avatar-btn"
                        onClick={() => onProfile(message.sender)}
                        aria-label={`查看 ${name} 的资料`}
                      >
                        <Avatar name={name} size={34} />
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
                        <button
                          type="button"
                          className="reply-action"
                          onClick={() => setReplyTarget(message)}
                        >
                          回复
                        </button>
                        {onReact && (
                          <button
                            type="button"
                            className="reply-action"
                            title={liked ? "取消赞" : "点赞"}
                            aria-label={liked ? "取消赞" : "点赞"}
                            aria-pressed={liked}
                            onClick={() =>
                              liked && onUnreact ? onUnreact(myReaction.id) : onReact(message.id, "👍")
                            }
                          >
                            👍
                          </button>
                        )}
                        {onOpenThread && (
                          <button
                            type="button"
                            className="reply-action"
                            onClick={() => onOpenThread(message)}
                          >
                            讨论{threadCount > 0 ? ` ${threadCount}` : ""}
                            {threadNew > 0 ? ` · 新 ${threadNew}` : ""}
                          </button>
                        )}
                        {onCopyLink && (
                          <button
                            type="button"
                            className="reply-action"
                            title="复制消息链接"
                            onClick={() => onCopyLink(message)}
                          >
                            链接
                          </button>
                        )}
                        {message.turnId && (
                          <button
                            type="button"
                            className="reply-action"
                            title="查看这轮的工作过程"
                            onClick={() => setTraceTurnId(message.turnId)}
                          >
                            过程
                          </button>
                        )}
                        {mine && !message.redacted && onEditMessage && message.msgtype === "m.text" && (
                          <button
                            type="button"
                            className="reply-action"
                            onClick={() => {
                              const next = window.prompt("编辑消息", message.text ?? "");
                              if (next != null && next.trim() && next.trim() !== message.text) {
                                onEditMessage(message.id, next.trim());
                              }
                            }}
                          >
                            编辑
                          </button>
                        )}
                        {mine && !message.redacted && onDeleteMessage && (
                          <button
                            type="button"
                            className="reply-action"
                            onClick={() => {
                              if (window.confirm("撤回这条消息？")) onDeleteMessage(message.id);
                            }}
                          >
                            撤回
                          </button>
                        )}
                      </div>
                    )}
                    {message.replyTo && (
                      <div className="reply-quote">
                        {parent
                          ? `${parent.displayName || parent.senderName}：${preview(
                              parent.msgtype === "m.image" ? "[图片]" : parent.text,
                            )}`
                          : "回复一条更早的消息"}
                      </div>
                    )}
                    <div
                      className={`bubble${mine ? " mine" : ""}${message.msgtype === "m.image" ? " media" : ""}`}
                    >
                      {renderContent(message, mentionPattern)}
                    </div>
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
                          return own && onUnreact ? (
                            <button
                              type="button"
                              className="reaction-chip own"
                              key={key}
                              title="点击撤销自己的 reaction"
                              onClick={() => onUnreact(own.id)}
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
                    {!mine && message.intent === "room_request" && message.room && (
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
                              onApproveTool(message.sender, message.tool ?? toolFromRequest(message.text))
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
                    {!mine && message.intent === "ask_human" && (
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
                  <Avatar name={member?.name ?? name} size={34} />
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
                  {lastTool && (
                    <div className="live-tools">
                      正在使用 {lastTool.name}
                      {detail ? ` · ${String(detail).slice(0, 90)}` : ""}
                    </div>
                  )}
                  {lastTool?.output ? (
                    <pre className="live-tool-output">{String(lastTool.output).slice(0, 1200)}</pre>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {room?.paused && (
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

      <footer className="composer">
        {pendingDecisions.length > 0 && (
          <section className="decision-tray" aria-label="待决策事项">
            <div className="decision-tray-head">
              <strong>需要你决定</strong>
              <span className="decision-count">{pendingDecisions.length} 项</span>
            </div>
            <div className="decision-list">
              {pendingDecisions.map((decision) => {
                const message = decision.message;
                const member = memberById.get(message.sender);
                const name = member?.displayName || message.displayName || message.senderName;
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
                          label:
                            option.key === option.text
                              ? option.key
                              : `${option.key} · ${preview(option.text, 32)}`,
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
                      <span className="decision-time">{timeShort(message.createdAt)}</span>
                    </div>
                    <p className="decision-summary">
                      {decision.kind === "ask_human"
                        ? message.question || message.text
                        : summarizeDecision(message.text)}
                    </p>
                    <div className="decision-actions">
                      {decision.kind === "tool" && (
                        <>
                          <button
                            type="button"
                            className="approve-tool"
                            onClick={() => onApproveTool(message.sender, decision.tool)}
                          >
                            批准 {decision.tool}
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
                        <button
                          type="button"
                          className="approve-tool"
                          onClick={() => onSend("确认", message.id)}
                        >
                          {/建议|推荐|RECOMMEND/i.test(String(message.text ?? ""))
                            ? "确认（按建议）"
                            : "确认"}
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
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      className="decision-source"
                      onClick={() => jumpToMessage(message.id)}
                    >
                      查看原文
                    </button>
                  </article>
                );
              })}
            </div>
          </section>
        )}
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
                      ? ` 正在使用 ${toolLabel(tool.name)}${toolDetail(tool) ? ` · ${toolDetail(tool)}` : ""}`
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

        {uploading && (
          <div className="thinking upload" aria-live="polite">
            <span className="thinking-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            正在上传文件…
          </div>
        )}

        {replyTarget && (
          <div className="reply-draft">
            <span>
              回复 {replyTarget.displayName || replyTarget.senderName}：
              {preview(replyTarget.msgtype === "m.image" ? "[图片]" : replyTarget.text)}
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

        {attachment && (
          <div className="attachment-draft">
            {attachment.preview ? (
              <img src={attachment.preview} alt={attachment.file.name} />
            ) : (
              <Icon name="paperclip" size={16} />
            )}
            <span className="attachment-name">{attachment.file.name}</span>
            <span className="attachment-size">{formatSize(attachment.file.size)}</span>
            <button type="button" className="icon-btn" onClick={clearAttachment} aria-label="移除附件">
              <Icon name="close" size={14} />
            </button>
          </div>
        )}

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
                  <span className="mention-name">{member.name}</span>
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
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              stageAttachment(file);
            }}
          />
          <button
            type="button"
            className="attach"
            onClick={() => fileRef.current?.click()}
            disabled={sending || uploading}
            title="发送图片或文件"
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
            disabled={(!value.trim() && !attachment) || sending || uploading}
            onClick={submit}
            aria-label="发送"
            title="发送"
          >
            <Icon name="send" size={19} />
          </button>
        </div>
        <p className="hint">
          Enter 发送 · Shift+Enter 换行 · @ 提及 agent · @all 全员 · 可粘贴图片/文件 · 附件 ≤8MB
        </p>
      </footer>

      {roomSettingsOpen && (
        <RoomSettingsModal room={room} onClose={closeRoomSettings} onSaved={onRoomSaved} />
      )}
      {traceTurnId && <TurnTraceModal turnId={traceTurnId} onClose={() => setTraceTurnId(null)} />}
    </section>
  );
}
