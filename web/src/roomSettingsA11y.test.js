import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const modal = read("./components/RoomSettingsModal.jsx");
const focus = read("./useDialogFocus.js");
const styles = read("./styles.css");

test("room settings dialog keeps modal semantics and focus trapping", () => {
  assert.match(modal, /role="dialog"/);
  assert.match(modal, /aria-modal="true"/);
  assert.match(modal, /aria-label="房间设置"/);
  assert.match(modal, /useDialogFocus\(onClose\)/);
  assert.match(modal, /e\.preventDefault\(\);\s*onClose\(\);/);
  assert.match(focus, /e\.key === "Escape"/);
  assert.match(focus, /e\.key !== "Tab"/);
  assert.match(focus, /onCloseRef\.current\(\)/);
});

test("every field has a label and the budget error is associated with its input", () => {
  for (const label of ["可见性", "发言方式", "每日预算 USD（0 = 不限）", "Leader"]) {
    assert.ok(modal.includes(`<span>${label}</span>`), `missing label: ${label}`);
  }
  assert.match(modal, /id=\{errorId\}/);
  assert.match(modal, /role="alert"/);
  assert.match(modal, /aria-invalid=\{budgetInvalid \|\| undefined\}/);
  assert.match(modal, /aria-describedby=\{budgetInvalid && error \? errorId : undefined\}/);
  // Native constraint validation would block submit() for a negative budget
  // before the custom role="alert" path can run.
  assert.match(modal, /<form className="form" onSubmit=\{submit\} noValidate/);
});

test("saving disables the fields and announces progress and result", () => {
  assert.match(modal, /<fieldset className="settings-fieldset" disabled=\{saving\}>/);
  assert.match(modal, /aria-busy=\{saving \|\| undefined\}/);
  assert.match(modal, /正在保存房间设置…/);
  assert.match(modal, /role="status"/);
  assert.match(modal, /aria-live="polite"/);
  assert.match(modal, /aria-atomic="true"/);
  assert.match(modal, /disabled=\{saving\}/);
});

test("room settings modal has a small-screen layout", () => {
  assert.match(styles, /\.sr-only\s*\{/);
  assert.match(styles, /\.settings-fieldset\s*\{/);
  assert.match(styles, /@media \(max-width: 520px\) \{/);
  assert.match(styles, /\.room-settings-modal \.field input,[\s\S]*?font-size: 16px;/);
});
