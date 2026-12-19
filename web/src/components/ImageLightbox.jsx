import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.5;

function clampZoom(value) {
  const next = Number(value);
  if (!Number.isFinite(next)) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(next.toFixed(2))));
}

export default function ImageLightbox({ images = [], index = 0, onClose, onNavigate }) {
  const list = Array.isArray(images) ? images : [];
  const safeIndex = Math.min(Math.max(0, Number(index) || 0), Math.max(0, list.length - 1));
  const current = list[safeIndex] ?? null;
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [baseSize, setBaseSize] = useState(null);
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const returnFocusRef = useRef(null);

  // Focus containment: remember the opener, focus the close button, lock the
  // page scroll while open, and restore focus when closed.
  useEffect(() => {
    returnFocusRef.current = typeof document !== "undefined" ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus?.();
    return () => {
      document.body.style.overflow = previousOverflow;
      const node = returnFocusRef.current;
      if (node && typeof node.focus === "function") {
        const restore = () => node.focus();
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(restore);
        } else {
          restore();
        }
      }
    };
  }, []);

  useEffect(() => {
    setZoom(MIN_ZOOM);
    setBaseSize(null);
  }, [current?.src]);

  useEffect(() => {
    if (!current) return undefined;
    const handleKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose?.();
        return;
      }
      if (event.key === "ArrowLeft" && list.length > 1) {
        event.preventDefault();
        onNavigate?.(-1);
        return;
      }
      if (event.key === "ArrowRight" && list.length > 1) {
        event.preventDefault();
        onNavigate?.(1);
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom((value) => clampZoom(value + ZOOM_STEP));
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        setZoom((value) => clampZoom(value - ZOOM_STEP));
        return;
      }
      if (event.key === "0") {
        event.preventDefault();
        setZoom(MIN_ZOOM);
        return;
      }
      if (event.key === "Tab") {
        const focusable = [...(dialogRef.current?.querySelectorAll("button, a[href]") ?? [])].filter(
          (node) => !node.disabled,
        );
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [current, list.length, onClose, onNavigate]);

  if (!current) return null;

  const onImageLoad = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    setBaseSize((previous) =>
      previous?.src === current.src ? previous : { src: current.src, width: rect.width, height: rect.height },
    );
  };
  const baseForCurrent = baseSize?.src === current.src ? baseSize : null;
  const zoomStyle =
    zoom > MIN_ZOOM && baseForCurrent
      ? {
          width: `${Math.round(baseForCurrent.width * zoom)}px`,
          height: `${Math.round(baseForCurrent.height * zoom)}px`,
          maxWidth: "none",
          maxHeight: "none",
        }
      : undefined;
  const fileName = current.fileName || current.alt || "image";
  const hasMultiple = list.length > 1;

  return (
    <div
      ref={dialogRef}
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={current.alt || "图片预览"}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div className="image-lightbox-toolbar">
        <button
          ref={closeRef}
          type="button"
          className="image-lightbox-close"
          onClick={() => onClose?.()}
          aria-label="关闭大图"
        >
          <Icon name="close" size={22} />
        </button>
      </div>
      {hasMultiple && (
        <>
          <button
            type="button"
            className="image-lightbox-nav prev"
            onClick={() => onNavigate?.(-1)}
            aria-label="上一张"
          >
            ‹
          </button>
          <button
            type="button"
            className="image-lightbox-nav next"
            onClick={() => onNavigate?.(1)}
            aria-label="下一张"
          >
            ›
          </button>
        </>
      )}
      <figure>
        <div className="image-lightbox-stage">
          <img
            key={current.src}
            src={current.src}
            alt={current.alt || "图片"}
            style={zoomStyle}
            onLoad={onImageLoad}
          />
        </div>
        {current.caption ? <figcaption>{current.caption}</figcaption> : null}
        <div className="image-lightbox-controls">
          <button
            type="button"
            className="image-lightbox-btn"
            onClick={() => setZoom((value) => clampZoom(value - ZOOM_STEP))}
            aria-label="缩小"
            disabled={zoom <= MIN_ZOOM}
          >
            −
          </button>
          <span className="image-lightbox-zoom" aria-live="polite">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="image-lightbox-btn"
            onClick={() => setZoom((value) => clampZoom(value + ZOOM_STEP))}
            aria-label="放大"
            disabled={zoom >= MAX_ZOOM}
          >
            +
          </button>
          <button
            type="button"
            className="image-lightbox-btn wide"
            onClick={() => setZoom(MIN_ZOOM)}
            aria-label="适应窗口"
            disabled={zoom <= MIN_ZOOM}
          >
            适应
          </button>
          <a
            className="image-lightbox-btn image-lightbox-download"
            href={current.src}
            download={fileName}
            target="_blank"
            rel="noreferrer"
          >
            下载原图
          </a>
          {hasMultiple && (
            <span className="image-lightbox-counter" aria-live="polite">
              {safeIndex + 1} / {list.length}
            </span>
          )}
        </div>
      </figure>
    </div>
  );
}
