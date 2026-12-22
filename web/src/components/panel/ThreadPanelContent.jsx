import { useEffect, useRef, useState } from "react";
import { api } from "../../api";

function timeOf(ts) {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export default function ThreadPanelContent({
  room,
  root,
  human,
  onSend,
  active = true,
  focusMessageId = null,
}) {
  const [messages, setMessages] = useState([]);
  const [value, setValue] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [next, setNext] = useState(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const listRef = useRef(null);
  const focusDoneRef = useRef(null);
  const auxControllersRef = useRef(new Set());

  const beginRequest = () => {
    const controller = new AbortController();
    auxControllersRef.current.add(controller);
    return controller;
  };
  const endRequest = (controller) => {
    auxControllersRef.current.delete(controller);
  };

  useEffect(() => {
    setMessages([]);
    setNext(null);
    setError("");
    setValue("");
    setSending(false);
    setLoadingOlder(false);
  }, [room?.id, root?.id]);

  // Collapsing, closing, switching tabs/rooms or unmounting aborts every
  // in-flight thread request instead of only ignoring its late result.
  useEffect(() => {
    const controllers = auxControllersRef.current;
    return () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, [room?.id, root?.id]);

  useEffect(() => {
    if (active) return;
    for (const controller of auxControllersRef.current) controller.abort();
    auxControllersRef.current.clear();
  }, [active, room?.id, root?.id]);

  useEffect(() => {
    if (!active || !room?.id || !root?.id) return undefined;
    const controller = new AbortController();
    const load = async () => {
      try {
        const res = await api.thread(room.id, root.id, { limit: 100, signal: controller.signal });
        if (!controller.signal.aborted) {
          setMessages(res.messages ?? []);
          setNext(res.next ?? null);
          setError("");
        }
      } catch (err) {
        if (controller.signal.aborted || err?.name === "AbortError") return;
        setError(err.message);
      }
    };
    load();
    const timer = setInterval(load, 2000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [active, room?.id, root?.id, retryToken]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages.length]);

  useEffect(() => {
    if (!focusMessageId) {
      focusDoneRef.current = null;
      return undefined;
    }
    if (!active || focusDoneRef.current === focusMessageId) return undefined;
    const el = listRef.current?.querySelector(`[data-id="${CSS.escape(focusMessageId)}"]`);
    if (!el) return undefined;
    focusDoneRef.current = focusMessageId;
    el.scrollIntoView({ block: "center" });
    el.classList.add("focus");
    const timer = setTimeout(() => el.classList.remove("focus"), 2500);
    return () => clearTimeout(timer);
  }, [active, focusMessageId, messages]);

  async function submit(event) {
    event.preventDefault();
    const text = value.trim();
    if (!text || sending || !root?.id) return;
    const controller = beginRequest();
    setSending(true);
    try {
      const ok = await onSend(text);
      if (!ok) return;
      // A successful send always clears the matching draft even if the panel
      // was collapsed/tab-switched (aborting the refresh controller) while
      // waiting; otherwise the sent text could be resubmitted after reopening.
      setValue((current) => (current.trim() === text ? "" : current));
      if (controller.signal.aborted) return;
      const res = await api.thread(room.id, root.id, { limit: 100, signal: controller.signal });
      if (!controller.signal.aborted) {
        setMessages(res.messages ?? []);
        setNext(res.next ?? null);
      }
    } catch (err) {
      if (!controller.signal.aborted && err?.name !== "AbortError") {
        setError(err.message ?? String(err));
      }
    } finally {
      endRequest(controller);
      setSending(false);
    }
  }

  async function loadOlder() {
    if (!next || loadingOlder || !root?.id) return;
    const controller = beginRequest();
    setLoadingOlder(true);
    try {
      const res = await api.thread(room.id, root.id, { from: next, limit: 100, signal: controller.signal });
      if (controller.signal.aborted) return;
      setMessages((prev) => {
        const ids = new Set((res.messages ?? []).map((message) => message.id));
        return [...(res.messages ?? []), ...prev.filter((message) => !ids.has(message.id))];
      });
      setNext(res.next ?? null);
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") return;
      setError(err.message);
    } finally {
      endRequest(controller);
      setLoadingOlder(false);
    }
  }

  if (!root?.id) {
    return (
      <div className="rp-thread">
        <p className="muted thread-empty">原消息不可用或已被清理。</p>
      </div>
    );
  }

  return (
    <div className="rp-thread">
      <div className="thread-list" ref={listRef}>
        <div className="thread-message thread-root-message" data-thread-root={root.id}>
          <div className="thread-message-top">
            <strong>{root.displayName || root.senderName || root.sender}</strong>
            <time>{timeOf(root.createdAt)}</time>
          </div>
          <p>{root.text}</p>
        </div>
        {next ? (
          <button type="button" className="ghost thread-more" onClick={loadOlder} disabled={loadingOlder}>
            {loadingOlder ? "加载中…" : "加载更早"}
          </button>
        ) : null}
        {messages.map((message) => (
          <div
            className={`thread-message${message.sender === human.id ? " mine" : ""}`}
            key={message.id}
            data-id={message.id}
          >
            <div className="thread-message-top">
              <strong>{message.displayName || message.senderName}</strong>
              <time>{timeOf(message.createdAt)}</time>
            </div>
            <p>{message.text}</p>
          </div>
        ))}
        {!messages.length && <p className="muted thread-empty">还没有回复，开始讨论。</p>}
        {error && (
          <div className="form-error rp-inline-error" role="alert">
            <span>{error}</span>
            <button type="button" className="ghost small" onClick={() => setRetryToken((n) => n + 1)}>
              重试
            </button>
          </div>
        )}
      </div>

      <form className="thread-composer" onSubmit={submit}>
        <input
          name="thread-message"
          autoComplete="off"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="回复这个 thread…"
          aria-label="回复 thread"
        />
        <button type="submit" className="primary" disabled={!value.trim() || sending}>
          发送
        </button>
      </form>
    </div>
  );
}
