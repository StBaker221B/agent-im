import { useSyncExternalStore } from "react";
import { getLanguage, setLanguage, subscribeLanguage, t } from "./i18n.mjs";

export function useI18n() {
  const language = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  return {
    language,
    setLanguage,
    t: (key, vars) => t(key, vars, language),
  };
}
