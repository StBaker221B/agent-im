import { useEffect, useState } from "react";
import Icon from "../Icon";
import { attachmentFromMessage, resolvePreviewKind } from "../../lib/right-panel.mjs";

const MAX_TEXT_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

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

function fetchErrorMessage(status) {
  if (status === 403 || status === 404) return "无权访问或文件不存在";
  if (status === 413) return "文件过大，请下载";
  return "加载失败，请重试";
}

export default function FilePreviewPanel({ attachment: attachmentProp = null, active = true }) {
  const attachment = attachmentProp?.url ? attachmentProp : attachmentFromMessage(attachmentProp);
  const kind = attachment
    ? resolvePreviewKind({
        mimetype: attachment.mimetype,
        name: attachment.name,
        size: attachment.size,
      })
    : "download-only";
  const [text, setText] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [tooLarge, setTooLarge] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const url = attachment?.url ?? null;

  useEffect(() => {
    setText(null);
    setError("");
    setTooLarge(false);
    if (!active || !url || kind !== "text") {
      setLoading(false);
      return undefined;
    }
    let alive = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    setLoading(true);
    (async () => {
      try {
        const res = await fetch(mediaSrc(url), { signal: controller.signal, credentials: "same-origin" });
        if (!res.ok) {
          if (alive) setError(fetchErrorMessage(res.status));
          return;
        }
        const contentType = String(res.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("text/html") || contentType.includes("svg")) {
          if (alive) {
            setError("出于安全考虑不预览 HTML/SVG");
          }
          return;
        }
        const length = Number(res.headers.get("content-length"));
        if (Number.isFinite(length) && length > MAX_TEXT_BYTES) {
          if (alive) setTooLarge(true);
          return;
        }
        const body = await res.text();
        if (!alive) return;
        if (new Blob([body]).size > MAX_TEXT_BYTES) {
          setTooLarge(true);
          return;
        }
        setText(body);
      } catch (err) {
        if (!alive) return;
        if (err?.name === "AbortError") setError("加载超时，请重试");
        else setError("加载失败，请重试");
      } finally {
        clearTimeout(timer);
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, url, kind, retryKey]);

  if (!attachment) {
    return <p className="muted rp-placeholder">文件不可用或已被清理。</p>;
  }

  const downloadHref = mediaSrc(attachment.url);
  const meta = [formatSize(attachment.size), attachment.mimetype].filter(Boolean).join(" · ");

  if (kind === "pdf") {
    return (
      <div className="rp-file">
        <div className="rp-file-top">
          <span className="rp-file-name">
            <Icon name="file" size={15} />
            {attachment.name}
          </span>
          <span className="rp-file-actions">
            <a href={downloadHref} target="_blank" rel="noreferrer">
              新标签打开
            </a>
            <a href={downloadHref} download={attachment.name} target="_blank" rel="noreferrer">
              下载
            </a>
          </span>
        </div>
        <p className="muted rp-file-hint">若无法显示，请使用「新标签打开」或「下载」。</p>
        <iframe className="rp-file-pdf" title={attachment.name} src={downloadHref} />
      </div>
    );
  }

  if (kind === "blocked" || kind === "download-only" || tooLarge) {
    const reason = tooLarge
      ? "文件过大（>512KB），请下载查看"
      : kind === "blocked"
        ? "出于安全考虑不预览 HTML/SVG"
        : "该文件类型不支持内联预览，请下载查看";
    return (
      <div className="rp-file">
        <div className="rp-file-fallback">
          <Icon name="file" size={26} />
          <strong>{attachment.name}</strong>
          <span className="muted">{meta}</span>
          <p className="muted">{reason}</p>
          <a
            className="primary small"
            href={downloadHref}
            download={attachment.name}
            target="_blank"
            rel="noreferrer"
          >
            下载
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="rp-file">
      <div className="rp-file-top">
        <span className="rp-file-name">
          <Icon name="file" size={15} />
          {attachment.name}
        </span>
        <span className="rp-file-actions">
          {text !== null ? (
            <button
              type="button"
              className="ghost small"
              onClick={() => navigator.clipboard?.writeText(text).catch(() => {})}
            >
              复制
            </button>
          ) : null}
          <a href={downloadHref} download={attachment.name} target="_blank" rel="noreferrer">
            下载
          </a>
        </span>
      </div>
      {meta ? <p className="muted rp-file-hint">{meta}</p> : null}
      {loading ? (
        <div className="rp-file-loading" role="status" aria-busy="true">
          <div className="skeleton skeleton-line" aria-hidden="true" />
          <div className="skeleton skeleton-line" aria-hidden="true" />
          <p className="muted">正在加载文件…</p>
        </div>
      ) : null}
      {error && !loading ? (
        <div className="inline-error" role="alert">
          <span className="form-error">{error}</span>
          <button type="button" className="ghost small" onClick={() => setRetryKey((value) => value + 1)}>
            重试
          </button>
        </div>
      ) : null}
      {!loading && !error && text !== null ? <pre className="rp-file-text">{text}</pre> : null}
    </div>
  );
}
