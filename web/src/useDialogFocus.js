import { useEffect, useRef } from "react";

/**
 * Focus the first field in a dialog, trap Tab inside it, close on Escape and
 * return focus to the trigger on unmount.
 */
export function useDialogFocus(onClose) {
  const ref = useRef(null);
  const onCloseRef = useRef(onClose);

  // Keep the latest handler without re-running the mount effect, otherwise a
  // parent re-render would steal focus back to the first field mid-typing.
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const previous = document.activeElement;

    const focusables = () =>
      [
        ...root.querySelectorAll(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter(
        (node) =>
          !node.matches(":disabled") && (node.offsetParent !== null || node === document.activeElement),
      );

    const preferred = root.querySelector(
      "input:not([disabled]), textarea:not([disabled]), select:not([disabled])",
    );
    (preferred ?? focusables()[0])?.focus();

    const onKey = (e) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      const index = list.indexOf(active);
      // Focus can sit on the body when the previously focused control becomes
      // disabled (e.g. while saving); keep it inside the dialog in that case.
      if (index === -1) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && index === 0) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && index === list.length - 1) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  return ref;
}
