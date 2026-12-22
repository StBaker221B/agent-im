import {
  APPEARANCE_SKINS,
  APPEARANCE_STYLES,
  APPEARANCE_THEMES,
  normalizeAppearance,
} from "../appearance.mjs";
import { LANGUAGES } from "../i18n.mjs";
import { useI18n } from "../i18n-react.js";

export default function AppearanceControls({
  appearance,
  onChange,
  compact = false,
  idPrefix = "appearance",
  prefersDark = false,
}) {
  const value = normalizeAppearance(appearance);
  const { t, language, setLanguage } = useI18n();
  const change = (patch) => onChange?.({ ...value, ...patch });
  const prefix = compact ? `${idPrefix}-quick` : idPrefix;
  const systemLabel = t(prefersDark ? "appearance.dark" : "appearance.light");
  const themeLabel = (item) =>
    item.id === "auto"
      ? t("appearance.followSystem", { theme: systemLabel })
      : t(`appearance.theme.${item.id}`);
  const themeHint = (id) =>
    id === "auto" ? t("appearance.systemHint", { theme: systemLabel }) : t(`appearance.theme.${id}.desc`);
  return (
    <div className={`appearance-controls${compact ? " appearance-controls-compact" : ""}`}>
      <div className="appearance-field">
        <label htmlFor={`${prefix}-language`}>{t("appearance.language")}</label>
        <select
          id={`${prefix}-language`}
          name="language"
          value={language}
          onChange={(event) => setLanguage(event.target.value)}
        >
          {LANGUAGES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <span className="appearance-hint">
          {language === "en" ? "UI language applies immediately" : "界面语言切换即时生效"}
        </span>
      </div>
      <div className="appearance-field">
        <label htmlFor={`${prefix}-style`}>{t("appearance.style")}</label>
        <select
          id={`${prefix}-style`}
          name="style"
          value={value.style}
          onChange={(event) => change({ style: event.target.value })}
        >
          {APPEARANCE_STYLES.map((item) => (
            <option key={item.id} value={item.id}>
              {t(`appearance.style.${item.id}`)}
            </option>
          ))}
        </select>
        <span className="appearance-hint">{t(`appearance.style.${value.style}.desc`)}</span>
      </div>
      <div className="appearance-field">
        <label htmlFor={`${prefix}-theme`}>{t("appearance.theme")}</label>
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
        <label htmlFor={`${prefix}-skin`}>{t("appearance.skin")}</label>
        <select
          id={`${prefix}-skin`}
          name="skin"
          value={value.skin}
          onChange={(event) => change({ skin: event.target.value })}
        >
          {APPEARANCE_SKINS.map((item) => (
            <option key={item.id} value={item.id}>
              {t(`appearance.skin.${item.id}`)}
            </option>
          ))}
        </select>
        <span className="appearance-hint">{t(`appearance.skin.${value.skin}.desc`)}</span>
      </div>
      {!compact && <p className="appearance-note">{t("appearance.note")}</p>}
    </div>
  );
}
