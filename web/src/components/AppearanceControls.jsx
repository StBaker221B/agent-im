import {
  APPEARANCE_SKINS,
  APPEARANCE_STYLES,
  APPEARANCE_THEMES,
  normalizeAppearance,
} from "../appearance.mjs";

export default function AppearanceControls({
  appearance,
  onChange,
  compact = false,
  idPrefix = "appearance",
  prefersDark = false,
}) {
  const value = normalizeAppearance(appearance);
  const change = (patch) => onChange?.({ ...value, ...patch });
  const prefix = compact ? `${idPrefix}-quick` : idPrefix;
  const systemLabel = prefersDark ? "深色" : "浅色";
  const themeLabel = (item) => (item.id === "auto" ? `跟随系统（当前：${systemLabel}）` : item.label);
  const themeHint = (id) =>
    id === "auto"
      ? `跟随系统偏好：当前显示为${systemLabel}，系统切换时实时生效`
      : (APPEARANCE_THEMES.find((item) => item.id === id)?.description ?? "");
  return (
    <div className={`appearance-controls${compact ? " appearance-controls-compact" : ""}`}>
      <div className="appearance-field">
        <label htmlFor={`${prefix}-style`}>风格</label>
        <select
          id={`${prefix}-style`}
          name="style"
          value={value.style}
          onChange={(event) => change({ style: event.target.value })}
        >
          {APPEARANCE_STYLES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <span className="appearance-hint">
          {APPEARANCE_STYLES.find((item) => item.id === value.style)?.description ?? ""}
        </span>
      </div>
      <div className="appearance-field">
        <label htmlFor={`${prefix}-theme`}>主题</label>
        <select
          id={`${prefix}-theme`}
          name="theme"
          value={value.theme}
          onChange={(event) => change({ theme: event.target.value })}
        >
          {APPEARANCE_THEMES.map((item) => (
            <option key={item.id} value={item.id}>
              {themeLabel(item)}
            </option>
          ))}
        </select>
        <span className="appearance-hint">{themeHint(value.theme)}</span>
      </div>
      <div className="appearance-field">
        <label htmlFor={`${prefix}-skin`}>皮肤</label>
        <select
          id={`${prefix}-skin`}
          name="skin"
          value={value.skin}
          onChange={(event) => change({ skin: event.target.value })}
        >
          {APPEARANCE_SKINS.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <span className="appearance-hint">
          {APPEARANCE_SKINS.find((item) => item.id === value.skin)?.description ?? ""}
        </span>
      </div>
      {!compact && (
        <p className="appearance-note">
          风格、主题与皮肤即时生效并保存在本机浏览器（localStorage）。S1 经典 IM、S2 三栏工作台、 S3 Agent
          指挥台均可实时切换；现有入口在三种风格中均可到达。
        </p>
      )}
    </div>
  );
}
