import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";
import {
  PANEL_DEFAULTS,
  createDragWidthScheduler,
  effectiveMaxWidth,
  stepPanelWidth,
} from "../lib/right-panel.mjs";

const TAB_META = {
  thread: { label: "讨论", icon: "at", title: "讨论" },
  activity: { label: "活动", icon: "activity", title: "Agent 活动" },
  message: { label: "详情", icon: "info", title: "消息详情" },
  file: { label: "文件", icon: "file", title: "文件预览" },
  search: { label: "搜索", icon: "search", title: "会话内搜索" },
};

function describeTab(tab, { room, workingCount = 0, threadRootAuthor = null } = {}) {
  const type = tab?.type ?? null;
  const base = TAB_META[type] ?? { label: "面板", icon: "panel", title: "右侧面板" };
  if (type === "activity") {
    return {
      ...base,
      subtitle: workingCount > 0 ? `${workingCount} 个在跑` : "全部空闲",
    };
  }
  if (type === "thread") {
    return { ...base, subtitle: threadRootAuthor || "" };
  }
  if (type === "search") {
    return { ...base, subtitle: room?.name || "" };
  }
  if (type === "file") {
    return {
      ...base,
      title: tab?.payload?.attachment?.name || base.title,
    };
  }
  return base;
}

function panelFocusables(root) {
  if (!root) return [];
  return [
    ...root.querySelectorAll(
      'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ].filter(
    (node) =>
      !node.matches(":disabled") &&
      node.getAttribute("aria-hidden") !== "true" &&
      (node.offsetParent !== null || node === document.activeElement),
  );
}

export default function RightPanel({
  mode = "docked",
  open = true,
  width = PANEL_DEFAULTS.width,
  minWidth = PANEL_DEFAULTS.minWidth,
  maxWidth = PANEL_DEFAULTS.maxWidth,
  tabs = [],
  activeTabId = null,
  room = null,
  panelRef = null,
  renderTab = null,
  workingCount = 0,
  threadRootAuthor = null,
  searchFocusNonce = 0,
  onSelectTab,
  onCloseTab,
  onCollapse,
  onWidthChange,
  onWidthCommit,
}) {
  const localRef = useRef(null);
  const rootRef = panelRef ?? localRef;
  const titleRef = useRef(null);
  const resizerRef = useRef(null);
  const resizerFocusedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastModeRef = useRef(mode);
  const lastSearchNonceRef = useRef(searchFocusNonce);
  const [liveWidth, setLiveWidth] = useState(width);
  const liveWidthRef = useRef(width);
  const dragCleanupRef = useRef(null);
  const dragSchedulerRef = useRef(null);

  const activeTab = tabs.find((tab) => tab.type === activeTabId) ?? tabs[0] ?? null;
  const activeType = activeTab?.type ?? null;
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const effectiveMax = effectiveMaxWidth(viewportWidth, { minWidth, maxWidth });
  const dragOptions = { minWidth, maxWidth };

  useEffect(() => {
    if (!dragCleanupRef.current) {
      liveWidthRef.current = width;
      setLiveWidth(width);
    }
  }, [width]);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      dragSchedulerRef.current?.dispose?.();
      dragSchedulerRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (open && mode === "docked") return;
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    dragSchedulerRef.current?.cancel?.();
  }, [open, mode]);

  useEffect(() => {
    const onFocusIn = (event) => {
      resizerFocusedRef.current = Boolean(event.target?.closest?.(".rp-resizer"));
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);

  const setCssWidth = (next) => {
    const wrap = rootRef.current?.closest?.(".chat-wrap");
    if (wrap) wrap.style.setProperty("--rp-width", `${Math.round(next)}px`);
  };

  const getDragScheduler = () => {
    if (!dragSchedulerRef.current) {
      dragSchedulerRef.current = createDragWidthScheduler({
        apply: (next) => {
          liveWidthRef.current = next;
          setCssWidth(next);
          resizerRef.current?.setAttribute("aria-valuenow", String(Math.round(next)));
        },
      });
    }
    return dragSchedulerRef.current;
  };

  const applyLiveWidth = (next) => {
    liveWidthRef.current = next;
    setLiveWidth(next);
    setCssWidth(next);
    resizerRef.current?.setAttribute("aria-valuenow", String(Math.round(next)));
  };

  const focusSearchInput = () => {
    window.requestAnimationFrame(() => {
      const input = rootRef.current?.querySelector("[data-rp-search-input]");
      if (input && typeof input.focus === "function") {
        input.focus();
        return;
      }
      titleRef.current?.focus?.();
    });
  };

  const focusTitle = () => {
    window.requestAnimationFrame(() => {
      titleRef.current?.focus?.();
    });
  };

  // Opening from collapsed/closed moves focus into the panel: search -> input,
  // other content -> title. Repeat clicks on an already active tab do not.
  useEffect(() => {
    const containsFocus = Boolean(rootRef.current?.contains(document.activeElement));
    const modeChanged = lastModeRef.current !== mode;
    const needsOpenFocus = open && !wasOpenRef.current;
    // Crossing docked -> overlay unmounts the resizer if it was focused; rescue
    // only that focus (or focus entering a sheet), never steal chat input focus.
    const needsResizerRescue =
      open && modeChanged && resizerFocusedRef.current && !containsFocus && mode !== "sheet";
    const needsSheetFocus =
      open && mode === "sheet" && !containsFocus && document.activeElement !== titleRef.current;
    if (needsOpenFocus || needsResizerRescue || needsSheetFocus) {
      if (activeType === "search") focusSearchInput();
      else focusTitle();
    }
    if (modeChanged || !open) resizerFocusedRef.current = false;
    wasOpenRef.current = open;
    lastModeRef.current = mode;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode]);

  useEffect(() => {
    if (searchFocusNonce === lastSearchNonceRef.current) return;
    lastSearchNonceRef.current = searchFocusNonce;
    if (!open || activeType !== "search") return;
    focusSearchInput();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchFocusNonce, open, activeType]);

  // Sheet mode: cover chat, mark chat inert/aria-hidden and lock background scroll.
  useEffect(() => {
    if (!(open && mode === "sheet")) return undefined;
    const panel = rootRef.current;
    const wrap = panel?.closest?.(".chat-wrap");
    const chat = wrap?.querySelector?.(".chat") ?? null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (chat) {
      chat.setAttribute("inert", "");
      chat.setAttribute("aria-hidden", "true");
    }
    return () => {
      document.body.style.overflow = previousOverflow;
      if (chat) {
        chat.removeAttribute("inert");
        chat.removeAttribute("aria-hidden");
      }
    };
  }, [open, mode, rootRef]);

  if (!tabs.length) return null;

  const meta = describeTab(activeTab, { room, workingCount, threadRootAuthor });
  const iconName = meta.icon;
  const isSheet = mode === "sheet";

  const handleCloseActive = () => {
    if (!activeType) return;
    onCloseTab?.(activeType);
  };

  const handleTabKeyDown = (event, index) => {
    const list = tabs;
    if (!list.length) return;
    let nextIndex = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % list.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + list.length) % list.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = list.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    const nextType = list[nextIndex]?.type;
    if (!nextType) return;
    onSelectTab?.(nextType);
    window.requestAnimationFrame(() => {
      rootRef.current?.querySelector?.(`#rp-tab-${CSS.escape(nextType)}`)?.focus?.();
    });
  };

  const handlePanelKeyDown = (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === "Escape") {
      if (event.target?.matches?.("[data-rp-search-input]") && event.target.value) return;
      event.preventDefault();
      event.stopPropagation();
      handleCloseActive();
      return;
    }
    if (event.key === "Tab" && isSheet) {
      const list = panelFocusables(rootRef.current);
      if (!list.length) {
        event.preventDefault();
        titleRef.current?.focus?.();
        return;
      }
      const index = list.indexOf(document.activeElement);
      if (index === -1) {
        event.preventDefault();
        list[0].focus();
      } else if (event.shiftKey && index === 0) {
        event.preventDefault();
        list[list.length - 1].focus();
      } else if (!event.shiftKey && index === list.length - 1) {
        event.preventDefault();
        list[0].focus();
      }
    }
  };

  const startDrag = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    resizerFocusedRef.current = true;
    const startX = event.clientX;
    const startWidth = liveWidthRef.current;
    const pointerId = event.pointerId;
    const separator = event.currentTarget;
    const scheduler = getDragScheduler();
    try {
      separator.setPointerCapture?.(pointerId);
    } catch {
      // synthetic pointer events without capture support still drag via window
    }
    const onMove = (moveEvent) => {
      const next = stepPanelWidth(startWidth, moveEvent.clientX - startX, window.innerWidth, dragOptions);
      // rAF-coalesced DOM-only update; no React state/host render per move.
      scheduler.schedule(next);
    };
    const onUp = () => {
      scheduler.flush();
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      try {
        separator.releasePointerCapture?.(pointerId);
      } catch {
        // ignore
      }
      onWidthCommit?.(liveWidthRef.current);
    };
    const onCancel = () => onUp();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    dragCleanupRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  };

  const commitKeyboardWidth = (next) => {
    const clamped = stepPanelWidth(next, 0, window.innerWidth, dragOptions);
    applyLiveWidth(clamped);
    onWidthChange?.(clamped);
    onWidthCommit?.(clamped);
  };

  const handleResizerKeyDown = (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const step = event.shiftKey ? 48 : 16;
    const base = liveWidthRef.current;
    let next;
    if (event.key === "ArrowLeft") next = stepPanelWidth(base, -step, window.innerWidth, dragOptions);
    else if (event.key === "ArrowRight") next = stepPanelWidth(base, step, window.innerWidth, dragOptions);
    else if (event.key === "Home") next = stepPanelWidth(minWidth, 0, window.innerWidth, dragOptions);
    else if (event.key === "End") next = effectiveMaxWidth(window.innerWidth, dragOptions);
    else if (event.key === "Enter")
      next = stepPanelWidth(PANEL_DEFAULTS.width, 0, window.innerWidth, dragOptions);
    else return;
    event.preventDefault();
    event.stopPropagation();
    commitKeyboardWidth(next);
  };

  const resetWidth = () => {
    commitKeyboardWidth(stepPanelWidth(PANEL_DEFAULTS.width, 0, window.innerWidth, dragOptions));
  };

  const roundedWidth = Math.round(liveWidth);
  const clampedMax = Math.max(minWidth, effectiveMax);

  const resizer =
    mode === "docked" && open ? (
      <div
        ref={resizerRef}
        className="rp-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整右侧面板宽度"
        aria-valuemin={minWidth}
        aria-valuemax={Math.round(clampedMax)}
        aria-valuenow={roundedWidth}
        tabIndex={0}
        title="拖拽调整宽度（←/→ ±16px，Shift ±48px，Home/End，双击重置）"
        onPointerDown={startDrag}
        onKeyDown={handleResizerKeyDown}
        onDoubleClick={resetWidth}
      />
    ) : null;

  const panel = (
    <aside
      id="right-panel"
      ref={rootRef}
      className={`right-panel rp-mode-${mode}`}
      data-panel-mode={mode}
      data-panel-open={open ? "true" : "false"}
      hidden={!open}
      role={isSheet ? "dialog" : "complementary"}
      aria-modal={isSheet ? "true" : undefined}
      aria-labelledby="right-panel-title"
      onKeyDown={handlePanelKeyDown}
    >
      <header className="rp-head">
        {isSheet ? (
          <button
            type="button"
            className="icon-btn rp-back"
            onClick={onCollapse}
            aria-label="返回会话"
            title="返回会话"
          >
            <Icon name="back" size={18} />
          </button>
        ) : null}
        <span className="rp-head-icon" aria-hidden="true">
          <Icon name={iconName} size={16} />
        </span>
        <div className="rp-heading">
          <h2 id="right-panel-title" ref={titleRef} tabIndex={-1}>
            {meta.title}
          </h2>
          {meta.subtitle ? <span className="rp-subtitle">{meta.subtitle}</span> : null}
        </div>
        <div className="rp-head-actions">
          {!isSheet ? (
            <button
              type="button"
              className="icon-btn rp-collapse"
              onClick={onCollapse}
              aria-label="折叠面板"
              title="折叠面板"
            >
              <Icon name="chevron-right" size={18} />
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn rp-close"
            onClick={handleCloseActive}
            aria-label="关闭当前页签"
            title="关闭当前页签"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>

      {tabs.length >= 2 ? (
        <div className="rp-tabs" role="tablist" aria-label="面板页签">
          {tabs.map((tab, index) => {
            const active = tab.type === activeTabId;
            const tabMeta = TAB_META[tab.type] ?? { label: tab.type, icon: "panel" };
            return (
              <button
                type="button"
                key={tab.type}
                id={`rp-tab-${tab.type}`}
                role="tab"
                className={`rp-tab${active ? " active" : ""}`}
                aria-selected={active}
                aria-controls={`rp-panel-${tab.type}`}
                tabIndex={active ? 0 : -1}
                onClick={() => onSelectTab?.(tab.type)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                <Icon name={tabMeta.icon} size={14} />
                <span>{tabMeta.label}</span>
                {tab.type === "activity" && workingCount > 0 ? (
                  <span className="rp-tab-badge">{workingCount}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="rp-body">
        {tabs.map((tab) => {
          const active = open && tab.type === activeTabId;
          const tabMeta = describeTab(tab, { room, workingCount, threadRootAuthor });
          return (
            <div
              key={tab.type}
              id={`rp-panel-${tab.type}`}
              role="tabpanel"
              className={`rp-panel-body rp-panel-body-${tab.type}`}
              aria-labelledby={tabs.length >= 2 ? `rp-tab-${tab.type}` : undefined}
              aria-label={tabs.length < 2 ? tabMeta.title : undefined}
              hidden={!active}
            >
              {typeof renderTab === "function" ? renderTab(tab, { active }) : null}
            </div>
          );
        })}
      </div>
    </aside>
  );

  return (
    <>
      {resizer}
      {panel}
    </>
  );
}
