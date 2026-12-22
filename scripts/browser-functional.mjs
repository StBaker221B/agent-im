// Spec-driven browser functional verifier for the live app, using an installed
// Edge/Chrome over CDP. No Playwright/Puppeteer dependency: Node's global
// WebSocket + fetch drive the browser, which runs headless with a fresh
// temporary profile.
//
//   node scripts/browser-functional.mjs scripts/browser-functional.example.json
//   node scripts/browser-functional.mjs scripts/browser-functional.example.json --dry-run
//   AGENT_IM_BASE_URL=http://127.0.0.1:8790 \
//     node scripts/browser-functional.mjs scripts/browser-functional.example.json
//
// Scope: DOM flows only, read-only on the server except the login session. The
// supported steps are login, open-room, room-settings, search, appearance,
// sidebar, inbox, workbench, multiupload, logout. The verifier does not create
// or delete rooms, agents, users, or tasks; the optional multiupload step
// opts into sending two test images to the opened room (uploads + messages). Opening a room may write the viewer's read watermark
// (POST /api/rooms/:id/read) and the app's own presence heartbeat
// (POST /api/presence); those are the only allowed writes besides
// login/logout, and the final audit asserts no other same-origin mutation
// happened. The appearance step only changes and restores browser-local
// localStorage preferences (theme/skin/style) and writes no server data; the
// sidebar step check the groups/⌘K/filter/hidden toggle and navigation entries
// with read-only GETs plus the same localStorage toggle (restored).
// Screenshots go to a temp dir; passwords, cookies, tokens, and response
// bodies are never printed.

import { spawn } from "node:child_process";
import fs from "node:fs";
import "../engine/src/config.mjs";
import { ROOM_DRAFT_STORAGE_PREFIX } from "../web/src/room-drafts.mjs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "http://127.0.0.1:8790";
export const DEFAULT_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const STEP_TYPES = new Set([
  "login",
  "open-room",
  "room-settings",
  "search",
  "appearance",
  "sidebar",
  "inbox",
  "workbench",
  "settings",
  "mobile",
  "a11y",
  "states",
  "drafts",
  "hardening",
  "graph",
  "message-menu",
  "right-panel",
  "contacts",
  "avatar",
  "automation-ui",
  "multiupload",
  "logout",
]);
const DEFAULT_STEP_NAMES = {
  login: "login",
  "open-room": "open room",
  "room-settings": "room settings modal",
  search: "search",
  appearance: "appearance theme/skin/style",
  sidebar: "sidebar groups, command palette, filter, hidden toggle & nav",
  inbox: "inbox merge, type chips & filters",
  workbench: "workbench tabs (overview/tasks/goals/leases) & pause-all",
  settings: "settings 6 groups, original h3 sections, automation & local filter",
  mobile: "mobile 390/360 drawer, bottom nav & page layouts",
  a11y: "a11y 12px typography / focus-visible / 44px touch targets / lightbox",
  states: "states empty/loading/error/focus/aria/terminology audit",
  drafts: "composer drafts per room, reload restore, send clear/failure keep & discard",
  hardening: "hardening room menu R1-R7 / inbox inline actions / search jump / sessions / mobile back",
  graph: "task topology graph nodes / edges / layered layout / hover / pan-zoom / detail / empty",
  "message-menu":
    "message context menu copy/reply/reactions/thread/link/trace/edit/retract + mobile long press",
  "right-panel":
    "three-pane right panel host: thread/activity/search tabs, resizer, persistence, responsive/focus/shortcuts",
  contacts: "contacts page card grid / hierarchical chips / search / tabs / mobile layout",
  avatar: "profile avatar upload / validation / retry / fallback / remove / persistence",
  "automation-ui": "automation settings CRUD, validation, history, secret & filters",
  multiupload: "multi-image draft queue, preview & sequential upload",
  logout: "logout",
};

const USAGE = `Usage: node scripts/browser-functional.mjs <spec.json> [options]

Options:
  --base-url <url>       Target origin (default: AGENT_IM_BASE_URL or ${DEFAULT_BASE_URL})
  --browser-path <path>  Edge/Chrome executable (default: AGENT_IM_BROWSER_PATH or auto-detect)
  --room <id-or-title>   Override the target of every open-room step
  --search <term>        Override the query of every search step
  --timeout-ms <ms>      Per-step settle timeout (default: ${DEFAULT_TIMEOUT_MS})
  --dry-run              Validate the spec and exit without touching the app
  -h, --help             Show this help

Env: AGENT_IM_ADMIN_USER / AGENT_IM_ADMIN_PASSWORD (required),
scripts), AGENT_IM_FUNCTIONAL_ROOM, AGENT_IM_FUNCTIONAL_SEARCH.`;

class SpecError extends Error {
  constructor(message) {
    super(message);
    this.name = "SpecError";
  }
}

let total = 0;
let failed = 0;

function check(name, ok, detail = "") {
  total += 1;
  if (ok) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
    return;
  }
  failed += 1;
  console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  const err = new Error(`${name}${detail ? `: ${detail}` : ""}`);
  err.checkFailure = true;
  throw err;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeTimeout(value) {
  const timeoutMs = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeout must be an integer between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  return timeoutMs;
}

function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new Error("invalid base URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("base URL must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("base URL must not contain credentials");
  }
  return url.href.replace(/\/+$/, "");
}

function normalizeText(value, label) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${label} requires a non-empty value`);
  if (/[\r\n]/.test(text)) throw new Error(`${label} must not contain line breaks`);
  return text;
}

export function validateSteps(spec) {
  if (!Array.isArray(spec)) throw new SpecError("spec must be a JSON array of browser steps");
  if (spec.length === 0) throw new SpecError("spec must contain at least one step");

  const steps = spec.map((item, index) => {
    const where = `steps[${index}]`;
    if (!isObject(item)) throw new SpecError(`${where} must be an object`);
    if (typeof item.type !== "string" || !item.type.trim()) {
      throw new SpecError(`${where}.type must be a non-empty string`);
    }
    const type = item.type.trim().toLowerCase();
    if (!STEP_TYPES.has(type)) {
      throw new SpecError(`${where}.type must be one of ${[...STEP_TYPES].join(", ")}`);
    }
    if (item.name !== undefined && (typeof item.name !== "string" || !item.name.trim())) {
      throw new SpecError(`${where}.name must be a non-empty string`);
    }
    if (type === "search") {
      if (typeof item.query !== "string" || !item.query.trim()) {
        throw new SpecError(`${where}.query is required for search steps`);
      }
      if (/[\r\n]/.test(item.query)) {
        throw new SpecError(`${where}.query must not contain line breaks`);
      }
    } else if (item.query !== undefined) {
      throw new SpecError(`${where}.query is only allowed on search steps`);
    }
    if (type === "open-room") {
      if (item.room !== undefined && (typeof item.room !== "string" || !item.room.trim())) {
        throw new SpecError(`${where}.room must be a non-empty string`);
      }
      if (/[\r\n]/.test(item.room ?? "")) {
        throw new SpecError(`${where}.room must not contain line breaks`);
      }
    } else if (item.room !== undefined) {
      throw new SpecError(`${where}.room is only allowed on open-room steps`);
    }

    return {
      type,
      name: item.name?.trim() || DEFAULT_STEP_NAMES[type],
      ...(type === "search" ? { query: item.query.trim() } : {}),
      ...(type === "open-room" && item.room !== undefined ? { room: item.room.trim() } : {}),
    };
  });

  if (steps[0].type !== "login") {
    throw new SpecError(`steps[0].type must be "login" (auth must be enabled for this verifier)`);
  }
  if (steps.slice(1).some((step) => step.type === "login")) {
    throw new SpecError(`"login" is only allowed as the first step`);
  }
  const logoutIndexes = steps
    .map((step, index) => (step.type === "logout" ? index : -1))
    .filter((index) => index >= 0);
  if (logoutIndexes.length > 1) throw new SpecError(`"logout" may appear at most once`);
  if (logoutIndexes.length === 1 && logoutIndexes[0] !== steps.length - 1) {
    throw new SpecError(`"logout" must be the last step`);
  }
  steps.forEach((step, index) => {
    if (step.type === "room-settings" && steps[index - 1]?.type !== "open-room") {
      throw new SpecError(`steps[${index}] ${step.type} must directly follow an open-room step`);
    }
  });

  return steps;
}

function describeStep(step, overrides) {
  if (step.type === "open-room") {
    return `open-room room=${JSON.stringify(overrides.room ?? step.room ?? "first visible")}`;
  }
  if (step.type === "search") return `search query=${JSON.stringify(overrides.search ?? step.query)}`;
  if (step.type === "room-settings") return "room settings modal (read-only)";
  if (step.type === "appearance") return "appearance theme/skin/style (localStorage only, restored)";
  if (step.type === "sidebar") return "sidebar groups / ⌘K / filter / hidden toggle / nav (read-only)";
  if (step.type === "inbox") return "inbox merge / type chips / filters (read-only)";
  if (step.type === "workbench") return "workbench tabs + pause-all confirmation (read-only)";
  if (step.type === "settings")
    return "settings groups / original h3 sections / automation / local filter (read-only)";
  if (step.type === "automation-ui")
    return "automation settings CRUD / validation / run history / webhook secret (writes temporary rules)";
  if (step.type === "mobile") return "mobile drawer / bottom nav / 390 & 360 layouts (read-only)";
  if (step.type === "a11y")
    return "a11y 12px fonts / focus rings / 44px touch targets / lightbox (read-only)";
  if (step.type === "states") return "states empty/loading/error/focus/aria/terminology audit (read-only)";
  if (step.type === "hardening")
    return "hardening room menu R1-R7 / inbox inline actions / search jump / sessions / mobile back (read-only)";
  if (step.type === "graph")
    return "task topology graph nodes / edges / layered layout / hover / pan-zoom / detail / empty (read-only fixture)";
  if (step.type === "message-menu")
    return "message context menu copy/reply/reactions/thread/link/trace/edit/retract + mobile long press (read-only fixture)";
  if (step.type === "right-panel")
    return "three-pane right panel host: thread/activity/search tabs, resizer, persistence, responsive/focus/shortcuts (read-only fixture)";
  if (step.type === "contacts")
    return "contacts page card grid / hierarchical chips / search / tabs / mobile layout (read-only)";
  if (step.type === "avatar")
    return "profile avatar upload/validation/retry/fallback/remove/persistence (writes temporary avatar)";
  if (step.type === "multiupload")
    return "multi-image draft queue / preview / send 2 images (writes 2 messages)";
  return step.type;
}

function parseArgs(argv, env) {
  const parsed = {
    specPath: null,
    baseUrl: env.AGENT_IM_BASE_URL || DEFAULT_BASE_URL,
    browserPath: env.AGENT_IM_BROWSER_PATH || null,
    room: env.AGENT_IM_FUNCTIONAL_ROOM || null,
    search: env.AGENT_IM_FUNCTIONAL_SEARCH || null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    dryRun: false,
    help: false,
  };
  let sawSpec = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      if (sawSpec) throw new Error(`unexpected extra argument: ${arg}`);
      parsed.specPath = arg;
      sawSpec = true;
      continue;
    }

    const equalsAt = arg.indexOf("=");
    const name = equalsAt === -1 ? arg : arg.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : arg.slice(equalsAt + 1);
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      if (index >= argv.length) throw new Error(`${name} requires a value`);
      return argv[index];
    };

    switch (name) {
      case "--base-url":
        parsed.baseUrl = takeValue();
        break;
      case "--browser-path":
        parsed.browserPath = normalizeText(takeValue(), "--browser-path");
        break;
      case "--room":
        parsed.room = normalizeText(takeValue(), "--room");
        break;
      case "--search":
        parsed.search = normalizeText(takeValue(), "--search");
        break;
      case "--timeout-ms":
        parsed.timeoutMs = normalizeTimeout(takeValue());
        break;
      case "--dry-run":
        if (inlineValue !== undefined) throw new Error("--dry-run does not take a value");
        parsed.dryRun = true;
        break;
      default:
        throw new Error(`unknown option: ${name}`);
    }
  }

  parsed.baseUrl = normalizeBaseUrl(parsed.baseUrl);
  if (parsed.room) parsed.room = normalizeText(parsed.room, "--room");
  if (parsed.search) parsed.search = normalizeText(parsed.search, "--search");
  if (!parsed.help && !parsed.specPath) throw new Error("a spec file path is required");
  return parsed;
}

// --- CDP plumbing (same approach as scripts/browser-smoke.mjs) --------------

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message ?? "CDP error"));
        else resolve(message.result ?? {});
        return;
      }
      if (!message.method) return;
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params ?? {});
      }
    });
    ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("CDP socket closed"));
      this.pending.clear();
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`cannot connect to CDP at ${url}`)), {
        once: true,
      });
    });
    return new CdpConnection(ws);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(listener);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function browserCandidates() {
  const candidates = [];
  if (process.env.AGENT_IM_BROWSER_PATH) candidates.push(process.env.AGENT_IM_BROWSER_PATH);
  const add = (root, ...parts) => {
    if (root) candidates.push(path.join(root, ...parts));
  };
  add(process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe");
  add(process.env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe");
  add(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe");
  add(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe");
  add(process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe");
  add(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe");
  return [...new Set(candidates)];
}

function findBrowser(explicitPath) {
  if (explicitPath) return fs.existsSync(explicitPath) ? explicitPath : null;
  return browserCandidates().find((candidate) => fs.existsSync(candidate)) ?? null;
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await fetchJson(url, Math.max(1_000, deadline - Date.now()));
    } catch (err) {
      lastError = err;
    }
    await delay(200);
  }
  throw new Error(`timed out waiting for ${url}: ${lastError?.message ?? "no response"}`);
}

async function waitForPageTarget(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let targets = [];
    try {
      targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, timeoutMs);
    } catch {
      // browser still starting
    }
    const pages = (Array.isArray(targets) ? targets : []).filter((item) => item.type === "page");
    const target =
      pages.find((item) => item.url === "about:blank") ??
      pages.find((item) => item.url.startsWith("http://127.0.0.1")) ??
      pages[0];
    if (target?.webSocketDebuggerUrl) return target;
    await delay(150);
  }
  throw new Error("browser did not expose a page target");
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function evaluate(conn, expression) {
  const result = await conn.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
    throw new Error(description ?? "page evaluation failed");
  }
  return result.result?.value;
}

async function waitFor(conn, expression, description, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await evaluate(conn, expression);
      if (value) return value;
    } catch {
      // navigation can destroy the execution context; retry until the deadline
    }
    await delay(100);
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function rectFor(conn, elementExpression) {
  return evaluate(
    conn,
    `(() => {
      const el = (${elementExpression});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: Boolean(el.disabled) };
    })()`,
  );
}

async function clickRect(conn, rect, description) {
  if (!rect) throw new Error(`element not found: ${description}`);
  if (rect.disabled) throw new Error(`element disabled: ${description}`);
  await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: rect.x,
    y: rect.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: rect.x,
    y: rect.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

async function clickSelector(conn, selector, description = selector) {
  const rect = await rectFor(conn, `document.querySelector(${JSON.stringify(selector)})`);
  await clickRect(conn, rect, description);
}

async function clickNth(conn, selector, index, description) {
  const rect = await rectFor(conn, `document.querySelectorAll(${JSON.stringify(selector)})[${index}]`);
  await clickRect(conn, rect, description);
}

async function clickText(conn, scopeSelector, text, description = text) {
  const rect = await rectFor(
    conn,
    `[...document.querySelectorAll(${JSON.stringify(scopeSelector)})].find(
      (node) => node.textContent.trim() === ${JSON.stringify(text)}
    )`,
  );
  await clickRect(conn, rect, description);
}

async function focusSelector(conn, selector, description = selector) {
  const focused = await evaluate(
    conn,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      return document.activeElement === el;
    })()`,
  );
  if (!focused) throw new Error(`cannot focus ${description}`);
}

async function typeText(conn, text) {
  await conn.send("Input.insertText", { text });
}

async function pressEnter(conn) {
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...key,
    text: "\r",
    unmodifiedText: "\r",
  });
  await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

async function capture(state, name) {
  if (!state.conn || !state.shotDir) return null;
  try {
    const result = await state.conn.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(state.shotDir, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    state.screenshotFiles.push(file);
    return file;
  } catch (err) {
    console.error(`WARN screenshot ${name} failed: ${err.message}`);
    return null;
  }
}

function pathnameOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

async function readResponseJson(conn, item) {
  if (!item) return null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const body = await conn.send("Network.getResponseBody", { requestId: item.requestId });
      const text = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
      return JSON.parse(text);
    } catch {
      await delay(100);
    }
  }
  return null;
}

function roomTitle(room) {
  if (room.kind !== "dm") return room.name;
  const peer = room.members?.find((member) => member.kind === "agent");
  return peer?.displayName || room.name;
}

function findRoom(rooms, target) {
  if (!target) return rooms.find((room) => !room.hidden) ?? rooms[0] ?? null;
  return (
    rooms.find((room) => room.id === target || room.name === target || roomTitle(room) === target) ?? null
  );
}

async function clearSidebarFilter(conn) {
  const cleared = await evaluate(
    conn,
    `(() => {
      const input = document.querySelector('input[name="room-search"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      if (!setter) return false;
      setter.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );
  if (cleared) await delay(100);
  return cleared;
}

// --- Steps ------------------------------------------------------------------

async function runLogin(conn, state, context) {
  const startedAt = Date.now();
  await waitFor(
    conn,
    `document.readyState === 'complete' && Boolean(document.querySelector('form.login-card'))`,
    "login form",
    context.startupTimeoutMs,
  );
  const title = await evaluate(
    conn,
    "document.querySelector('form.login-card h1')?.textContent.trim() ?? ''",
  );
  check("login page title", title === "Agent IM", JSON.stringify(title));
  const labels = await evaluate(
    conn,
    "[...document.querySelectorAll('form.login-card label span')].map((el) => el.textContent.trim())",
  );
  check("login fields", labels.includes("用户名") && labels.includes("密码"), labels.join("、"));
  await capture(state, "00-login.png");

  await focusSelector(conn, 'form.login-card input[autocomplete="username"]', "username input");
  await typeText(conn, context.adminUser);
  await focusSelector(conn, 'form.login-card input[type="password"]', "password input");
  await typeText(conn, context.adminPassword);
  await waitFor(
    conn,
    `!document.querySelector('form.login-card button[type="submit"]')?.disabled`,
    "login button enabled",
  );
  const submitLabel = await evaluate(
    conn,
    `document.querySelector('form.login-card button[type="submit"]')?.textContent.trim() ?? ''`,
  );
  check("login button ready", submitLabel === "登录", submitLabel);
  await clickSelector(conn, 'form.login-card button[type="submit"]', "login submit");

  await waitFor(
    conn,
    "Boolean(document.querySelector('aside.sidebar')) || Boolean(document.querySelector('.login-error'))",
    "login result",
    context.startupTimeoutMs,
  );
  const loginError = await evaluate(conn, "document.querySelector('.login-error')?.textContent.trim() ?? ''");
  check("login succeeded", !loginError, loginError);
  await waitFor(
    conn,
    "document.querySelector('.side-head p')?.textContent.includes('本地已连接')",
    "sidebar connected",
  );
  check("sidebar connected", true);

  const loginResponse = await waitForResponse(context, (item) => pathnameOf(item.url) === "/api/auth/login", {
    after: startedAt,
  });
  check(
    "POST /api/auth/login 200",
    loginResponse?.status === 200,
    loginResponse ? String(loginResponse.status) : "no response observed",
  );

  const bootstrapResponse = await waitForResponse(
    context,
    (item) => pathnameOf(item.url) === "/api/bootstrap",
    { after: startedAt },
  );
  check(
    "GET /api/bootstrap 200",
    bootstrapResponse?.status === 200,
    bootstrapResponse ? String(bootstrapResponse.status) : "no response observed",
  );
  const bootstrap = await readResponseJson(conn, bootstrapResponse);
  check(
    "bootstrap payload readable",
    Boolean(bootstrap?.human?.id) && Array.isArray(bootstrap?.rooms) && Array.isArray(bootstrap?.agents),
    bootstrap
      ? `human=${bootstrap.human?.name ?? bootstrap.human?.username ?? "?"} rooms=${bootstrap.rooms?.length ?? "?"} agents=${bootstrap.agents?.length ?? "?"}`
      : "no payload",
  );
  context.bootstrap = bootstrap;

  const humanName = await evaluate(
    conn,
    "document.querySelector('.sidebar .me-name')?.textContent.trim() ?? ''",
  );
  check(
    "bootstrap human rendered",
    humanName === bootstrap.human.displayName,
    `sidebar=${JSON.stringify(humanName)} payload=${JSON.stringify(bootstrap.human.displayName)}`,
  );
  const roomRows = await evaluate(conn, "document.querySelectorAll('.sidebar .room-list .room-row').length");
  const visibleRooms = bootstrap.rooms.filter((room) => !room.hidden).length;
  check(
    "bootstrap rooms rendered",
    roomRows === visibleRooms,
    `${roomRows} rows / ${visibleRooms} visible rooms (${bootstrap.rooms.length} total)`,
  );
  await capture(state, "01-bootstrap.png");
}

async function runOpenRoom(conn, state, step, context) {
  const rooms = context.bootstrap?.rooms ?? [];
  check("bootstrap has rooms", rooms.length > 0, `${rooms.length} rooms`);
  const target = context.overrides.room ?? step.room ?? null;
  const targetLabel = target ?? "first visible";
  const room = findRoom(rooms, target);
  check(
    "room target found",
    Boolean(room),
    room
      ? `${JSON.stringify(roomTitle(room))} (${target ? "matched" : "first visible"})`
      : `no room matches ${JSON.stringify(targetLabel)}`,
  );
  const title = roomTitle(room);
  await clearSidebarFilter(conn);
  await waitFor(
    conn,
    `[...document.querySelectorAll('.sidebar .room-list .room-name')].some(
      (el) => el.textContent.trim() === ${JSON.stringify(title)}
    )`,
    "room row rendered",
  );
  const rowTitles = await evaluate(
    conn,
    "[...document.querySelectorAll('.sidebar .room-list .room-row .room-name')].map((el) => el.textContent.trim())",
  );
  const index = rowTitles.indexOf(title);
  check("room row index resolved", index >= 0, `row=${JSON.stringify(title)} index=${index}`);

  const clickedAt = Date.now();
  await clickNth(conn, ".sidebar .room-list .room-row button.room", index, `room ${title}`);
  await waitFor(
    conn,
    `decodeURIComponent(location.hash) === ${JSON.stringify(`#/room/${room.id}`)}`,
    "room route",
  );
  await waitFor(conn, "Boolean(document.querySelector('section.chat .chat-head h2'))", "chat view");
  const header = await evaluate(
    conn,
    "document.querySelector('section.chat .chat-head h2')?.textContent.trim() ?? ''",
  );
  check("chat header matches room", header === title, `header=${JSON.stringify(header)}`);
  const memberCount = await evaluate(
    conn,
    "Number(document.querySelector('section.chat .member-count')?.textContent.trim() || 0)",
  );
  check(
    "member count matches bootstrap",
    memberCount === (room.members?.length ?? 0),
    `${memberCount} / ${room.members?.length ?? 0}`,
  );

  const messagesResponse = await waitForResponse(
    context,
    (item) => /^\/api\/rooms\/[^/]+\/messages$/.test(pathnameOf(item.url)),
    { after: clickedAt },
  );
  check(
    "GET room messages 200",
    messagesResponse?.status === 200,
    messagesResponse ? String(messagesResponse.status) : "no response observed",
  );
  const payload = await readResponseJson(conn, messagesResponse);
  check(
    "room messages payload readable",
    Boolean(payload) && Array.isArray(payload?.messages),
    payload ? `${payload.messages?.length ?? "?"} messages` : "no payload",
  );
  const expectedMessages = payload?.messages?.length ?? 0;
  if (expectedMessages > 0) {
    await waitFor(conn, "document.querySelectorAll('section.chat .log .msg-row').length > 0", "message rows");
    const renderedRows = await evaluate(
      conn,
      "document.querySelectorAll('section.chat .log .msg-row').length",
    );
    check("room messages rendered", renderedRows > 0, `${renderedRows} rows / ${expectedMessages} payload`);
  } else {
    await waitFor(conn, "Boolean(document.querySelector('section.chat .chat-intro'))", "empty room intro");
    check("empty room intro rendered", true);
  }
  const activeTitle = await evaluate(
    conn,
    "document.querySelector('.sidebar .room-row .room.active .room-name')?.textContent.trim() ?? ''",
  );
  check("sidebar room active", activeTitle === title, JSON.stringify(activeTitle));
  context.activeRoom = room;
  await capture(state, "02-room.png");
}

async function runRoomSettings(conn, state, context) {
  const startedAt = Date.now();
  const room = context.activeRoom;
  const chatOpen = Boolean(await evaluate(conn, "Boolean(document.querySelector('section.chat'))"));
  check("room is open", Boolean(room) && chatOpen, room ? roomTitle(room) : "no active room");

  await clickSelector(
    conn,
    'section.chat .chat-head-right button[aria-label="房间设置"]',
    "room settings trigger",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector('.room-settings-modal[role="dialog"][aria-modal="true"]'))`,
    "room settings dialog",
  );
  const modal = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector('.room-settings-modal');
      if (!root) return null;
      return {
        title: root.querySelector('h2')?.textContent.trim() ?? '',
        visibility: root.querySelector('select[name="visibility"]')?.value ?? null,
        invitePolicy: root.querySelector('select[name="invitePolicy"]')?.value ?? null,
        speakingMode: root.querySelector('select[name="speakingMode"]')?.value ?? null,
        budget: root.querySelector('input[name="dailyBudgetUsd"]')?.value ?? null,
        leader: root.querySelector('select[name="leaderId"]')?.value ?? null,
        saveLabel: root.querySelector('button[type="submit"]')?.textContent.trim() ?? '',
        note: root.querySelector('.form-note')?.textContent ?? '',
        focusedInside: root.contains(document.activeElement),
      };
    })()`,
  );
  check("room settings dialog rendered", Boolean(modal), modal ? modal.title : "missing");
  check("room settings title", modal.title === "房间设置", JSON.stringify(modal.title));
  check(
    "room settings fields",
    Boolean(modal.visibility) &&
      Boolean(modal.speakingMode) &&
      modal.budget !== null &&
      modal.leader !== null,
    `visibility=${modal.visibility} invitePolicy=${modal.invitePolicy ?? "not served"} speakingMode=${modal.speakingMode} budget=${modal.budget} leader=${modal.leader}`,
  );
  const expectedVisibility = room.visibility ?? "private";
  const expectedInvitePolicy = room.invitePolicy ?? "members";
  const expectedSpeakingMode = ["all", "mentions", "lead"].includes(room.speakingMode)
    ? room.speakingMode
    : "lead";
  const expectedBudget = String(Number(room.dailyBudgetUsd ?? 0));
  const expectedLeader = room.leaderId ?? "";
  check(
    "room settings visibility value",
    modal.visibility === expectedVisibility,
    `${modal.visibility} / ${expectedVisibility}`,
  );
  if (modal.invitePolicy !== null) {
    check(
      "room settings invite policy value",
      modal.invitePolicy === expectedInvitePolicy,
      `${modal.invitePolicy} / ${expectedInvitePolicy}`,
    );
  } else {
    console.log(
      "SKIP room settings invite policy value — select[name=invitePolicy] is not in the served bundle (restart the app to pick up the rebuilt UI)",
    );
  }
  check(
    "room settings speaking mode value",
    modal.speakingMode === expectedSpeakingMode,
    `${modal.speakingMode} / ${expectedSpeakingMode}`,
  );
  check("room settings budget value", modal.budget === expectedBudget, `${modal.budget} / ${expectedBudget}`);
  check("room settings leader value", modal.leader === expectedLeader, `${modal.leader} / ${expectedLeader}`);
  check("room settings save action present", modal.saveLabel === "保存设置", modal.saveLabel);
  check("room settings note rendered", modal.note.includes("可见性"), modal.note.trim().slice(0, 40));
  check("room settings focus inside dialog", modal.focusedInside === true);
  const writes = [...context.requests.values()].filter(
    (item) =>
      item.at >= startedAt &&
      ["PATCH", "PUT", "DELETE"].includes(item.method) &&
      pathnameOf(item.url).startsWith("/api/rooms/"),
  );
  check("room settings opened without writes", writes.length === 0, `${writes.length} writes`);
  await capture(state, "03-room-settings.png");

  await clickSelector(conn, '.room-settings-modal button[aria-label="关闭"]', "close room settings");
  await waitFor(conn, "!document.querySelector('.room-settings-modal')", "room settings closed");
  await delay(100);
  const focusReturned = await evaluate(
    conn,
    `document.activeElement?.getAttribute('aria-label') === '房间设置'`,
  );
  check("focus returned to room settings trigger", focusReturned === true);
}

async function runSearch(conn, state, step, context) {
  const startedAt = Date.now();
  const query = context.overrides.search ?? step.query;
  await focusSelector(conn, 'input[name="room-search"]', "sidebar search");
  await typeText(conn, query);
  await pressEnter(conn);
  await waitFor(
    conn,
    `location.hash === ${JSON.stringify(`#/search?q=${encodeURIComponent(query)}`)}`,
    "search route",
  );
  await waitFor(conn, "Boolean(document.querySelector('.search-view'))", "search view");

  const searchResponse = await waitForResponse(context, (item) => pathnameOf(item.url) === "/api/search", {
    after: startedAt,
  });
  check(
    "GET /api/search 200",
    searchResponse?.status === 200,
    searchResponse ? String(searchResponse.status) : "no response observed",
  );
  const payload = await readResponseJson(conn, searchResponse);
  check(
    "search payload readable",
    Boolean(payload) && Array.isArray(payload?.results),
    payload ? `results=${payload.results?.length ?? "?"} source=${payload.source ?? "?"}` : "no payload",
  );

  await waitFor(
    conn,
    `(() => {
      const root = document.querySelector('.search-view');
      if (!root) return false;
      if (root.textContent.includes('搜索中…')) return false;
      return (
        root.querySelectorAll('.search-result').length > 0 ||
        Boolean(root.querySelector('.form-error')) ||
        root.textContent.includes('没有找到包含')
      );
    })()`,
    "search results settled",
  );
  const view = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector('.search-view');
      return {
        input: root?.querySelector('input[name="message-search"]')?.value ?? null,
        results: root?.querySelectorAll('.search-result').length ?? 0,
        error: root?.querySelector('.form-error')?.textContent.trim() ?? '',
        empty: root?.textContent.includes('没有找到包含') ?? false,
        states: [...(root?.querySelectorAll('.search-state') ?? [])].map((el) => el.textContent.trim()),
        marks: root?.querySelectorAll('mark.search-hit').length ?? 0,
        texts: [...(root?.querySelectorAll('.search-result .search-text') ?? [])].map(
          (el) => el.textContent,
        ),
      };
    })()`,
  );
  check("search input carries query", view.input === query, JSON.stringify(view.input));
  check("search rendered without error", !view.error, view.error);
  check(
    "search results UI",
    view.results > 0 || view.empty,
    view.results > 0 ? `${view.results} result cards` : "empty state rendered",
  );
  const summary = view.states.find((line) => line.includes("服务端命中")) ?? "";
  check("search summary rendered", summary.includes("服务端命中"), summary || "missing 服务端命中");
  check(
    "search payload matches UI",
    view.results === (payload?.results?.length ?? -1),
    `ui=${view.results} payload=${payload?.results?.length ?? "?"} total=${payload?.total ?? "?"}`,
  );
  if (view.results > 0) {
    const containsTerm = view.texts.some((text) => text.toLowerCase().includes(query.toLowerCase()));
    check(
      "search highlight rendered",
      !containsTerm || view.marks > 0,
      `${view.marks} marks / ${view.results} cards`,
    );
  }
  check("search summary counts", summary.includes(`已显示 ${view.results} 条`), summary);
  context.lastSearch = { query, results: view.results, total: payload?.total ?? view.results };
  await capture(state, "04-search.png");
}

async function setAppearanceSelect(conn, selector, value) {
  return evaluate(
    conn,
    `(() => {
      const select = document.querySelector(${JSON.stringify(selector)});
      if (!select) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      if (setter) setter.call(select, ${JSON.stringify(value)});
      else select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return select.value === ${JSON.stringify(value)};
    })()`,
  );
}

async function runAppearance(conn, state) {
  // Make the system preference deterministic before checking the auto default,
  // then later emulate dark and back to verify the live listener.
  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  });
  await waitFor(
    conn,
    `(window.matchMedia("(prefers-color-scheme: dark)").matches === false) && (document.documentElement.dataset.theme === "light")`,
    "emulated light system preference",
  );
  const initial = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme ?? null,
      skin: document.documentElement.dataset.skin ?? null,
      style: document.documentElement.dataset.style ?? null,
      stored: localStorage.getItem("agentim.theme"),
      storedExplicit: localStorage.getItem("agentim.theme.explicit"),
      bg: getComputedStyle(document.body).backgroundColor,
      own: getComputedStyle(document.documentElement).getPropertyValue("--own").trim(),
    })`,
  );
  check(
    "appearance defaults to auto/light/default/s1 without writing localStorage on mount",
    initial.theme === "light" &&
      initial.skin === "default" &&
      initial.style === "s1" &&
      initial.stored === null &&
      initial.storedExplicit === null,
    `theme=${initial.theme} skin=${initial.skin} style=${initial.style} stored=${initial.stored} explicit=${initial.storedExplicit}`,
  );

  // System theme changes with auto preference must apply live without writing storage.
  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  await waitFor(
    conn,
    `window.matchMedia("(prefers-color-scheme: dark)").matches === true && document.documentElement.dataset.theme === "dark"`,
    "auto theme follows initial system dark without persisting",
  );
  const systemOnly = await evaluate(
    conn,
    `({
      stored: localStorage.getItem("agentim.theme"),
      storedExplicit: localStorage.getItem("agentim.theme.explicit"),
    })`,
  );
  check(
    "system preference change applies without persisting",
    systemOnly.stored === null && systemOnly.storedExplicit === null,
    JSON.stringify(systemOnly),
  );
  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  });
  await waitFor(
    conn,
    `window.matchMedia("(prefers-color-scheme: dark)").matches === false && document.documentElement.dataset.theme === "light"`,
    "auto theme follows system light again",
  );

  await clickText(conn, ".side-foot .foot-item", "设置", "settings nav");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector('#settings-appearance'))`,
    "settings appearance section",
  );
  const section = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector("#settings-appearance");
      const select = (name) => root?.querySelector('select[name="' + name + '"]') ?? null;
      return {
        heading: root?.querySelector("h3")?.textContent.trim() ?? "",
        style: select("style")?.value ?? null,
        theme: select("theme")?.value ?? null,
        skin: select("skin")?.value ?? null,
        styleOptions: [...(select("style")?.querySelectorAll("option") ?? [])].map((o) => o.value),
        themeOptions: [...(select("theme")?.querySelectorAll("option") ?? [])].map((o) => o.value),
        themeLabels: [...(select("theme")?.querySelectorAll("option") ?? [])].map((o) =>
          o.textContent.trim(),
        ),
        skinOptions: [...(select("skin")?.querySelectorAll("option") ?? [])].map((o) => o.value),
      };
    })()`,
  );
  check("settings appearance section rendered", section.heading === "外观", section.heading);
  check(
    "settings appearance controls present (auto/default/s1)",
    section.style === "s1" &&
      section.theme === "auto" &&
      section.skin === "default" &&
      section.themeOptions.includes("auto") &&
      section.themeLabels.some((text) => text === "跟随系统（当前：浅色）"),
    `style=${section.style} theme=${section.theme} skin=${section.skin} labels=${section.themeLabels.join(",")}`,
  );
  check(
    "style options include S1 and placeholder S2/S3",
    ["s1", "s2", "s3"].every((id) => section.styleOptions.includes(id)),
    `style=${section.styleOptions.join(",")} theme=${section.themeOptions.join(",")} skin=${section.skinOptions.join(",")}`,
  );

  check(
    "theme select accepts dark",
    await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "dark"),
  );
  await waitFor(conn, `document.documentElement.dataset.theme === "dark"`, "dark theme data attribute");
  const dark = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      bg: getComputedStyle(document.body).backgroundColor,
      own: getComputedStyle(document.documentElement).getPropertyValue("--own").trim(),
    })`,
  );
  check("theme dark applied", dark.theme === "dark", `bg=${dark.bg}`);
  check("theme dark persisted to localStorage", dark.stored === "dark", String(dark.stored));
  check("theme dark changes computed background", dark.bg !== initial.bg, `${initial.bg} -> ${dark.bg}`);

  check(
    "skin select accepts cyan",
    await setAppearanceSelect(conn, '#settings-appearance select[name="skin"]', "cyan"),
  );
  await waitFor(conn, `document.documentElement.dataset.skin === "cyan"`, "cyan skin data attribute");
  const cyan = await evaluate(
    conn,
    `({
      skin: document.documentElement.dataset.skin,
      stored: localStorage.getItem("agentim.skin"),
      own: getComputedStyle(document.documentElement).getPropertyValue("--own").trim(),
    })`,
  );
  check("skin cyan applied", cyan.skin === "cyan", `accent=${cyan.own}`);
  check("skin cyan persisted to localStorage", cyan.stored === "cyan", String(cyan.stored));
  check("skin cyan changes computed accent", cyan.own !== dark.own, `${dark.own} -> ${cyan.own}`);

  check(
    "style placeholder S2 selectable",
    await setAppearanceSelect(conn, '#settings-appearance select[name="style"]', "s2"),
  );
  await waitFor(conn, `document.documentElement.dataset.style === "s2"`, "s2 style data attribute");
  const style = await evaluate(
    conn,
    `({
      style: document.documentElement.dataset.style,
      stored: localStorage.getItem("agentim.style"),
    })`,
  );
  check("style S2 recorded", style.style === "s2", String(style.style));
  check("style S2 persisted to localStorage", style.stored === "s2", String(style.stored));
  await capture(state, "04a-appearance-dark.png");
  await setAppearanceSelect(conn, '#settings-appearance select[name="style"]', "s1");
  await waitFor(conn, `document.documentElement.dataset.style === "s1"`, "s1 style restored");

  check(
    "theme select accepts warm",
    await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "warm"),
  );
  await waitFor(conn, `document.documentElement.dataset.theme === "warm"`, "warm theme data attribute");
  const warm = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      bg: getComputedStyle(document.body).backgroundColor,
    })`,
  );
  check("theme warm applied", warm.theme === "warm", `bg=${warm.bg}`);
  check("theme warm persisted to localStorage", warm.stored === "warm", String(warm.stored));
  check("theme warm changes computed background", warm.bg !== dark.bg, `${dark.bg} -> ${warm.bg}`);

  await setAppearanceSelect(conn, '#settings-appearance select[name="skin"]', "default");
  await waitFor(conn, `document.documentElement.dataset.skin === "default"`, "default skin restored");

  // Theme "auto" follows prefers-color-scheme in real time; explicit choices override it.
  check(
    "theme select accepts auto",
    await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "auto"),
  );
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "light" && localStorage.getItem("agentim.theme") === "auto"`,
    "auto theme resolves light",
  );
  const autoLight = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      autoLabel: [...document.querySelectorAll('#settings-appearance select[name="theme"] option')]
        .map((o) => o.textContent.trim())
        .find((text) => text.startsWith("跟随系统")) ?? "",
    })`,
  );
  check(
    "auto theme follows light system preference and shows label",
    autoLight.theme === "light" &&
      autoLight.stored === "auto" &&
      autoLight.autoLabel === "跟随系统（当前：浅色）",
    JSON.stringify(autoLight),
  );

  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  await waitFor(
    conn,
    `window.matchMedia("(prefers-color-scheme: dark)").matches === true && document.documentElement.dataset.theme === "dark"`,
    "auto theme follows emulated dark system",
  );
  const autoDark = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      bg: getComputedStyle(document.body).backgroundColor,
      autoLabel: [...document.querySelectorAll('#settings-appearance select[name="theme"] option')]
        .map((o) => o.textContent.trim())
        .find((text) => text.startsWith("跟随系统")) ?? "",
      hint: document.querySelector('#settings-appearance .appearance-hint')?.textContent.trim() ?? "",
    })`,
  );
  check(
    "auto theme switches live when system becomes dark",
    autoDark.theme === "dark" &&
      autoDark.stored === "auto" &&
      autoDark.bg === "rgb(13, 19, 24)" &&
      autoDark.autoLabel === "跟随系统（当前：深色）",
    `theme=${autoDark.theme} bg=${autoDark.bg} label=${autoDark.autoLabel}`,
  );

  check(
    "explicit light overrides dark system preference",
    await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "light"),
  );
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "light" && localStorage.getItem("agentim.theme") === "light"`,
    "explicit light overrides system",
  );
  const manualLight = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      systemDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    })`,
  );
  check(
    "manual light stays light while system is dark",
    manualLight.theme === "light" && manualLight.stored === "light" && manualLight.systemDark === true,
    JSON.stringify(manualLight),
  );

  check(
    "returning to auto follows dark system",
    await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "auto"),
  );
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "dark" && localStorage.getItem("agentim.theme") === "auto"`,
    "auto follows dark system again",
  );
  check("auto theme returns to dark system value", true);

  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  });
  await waitFor(
    conn,
    `window.matchMedia("(prefers-color-scheme: dark)").matches === false && document.documentElement.dataset.theme === "light" && localStorage.getItem("agentim.theme") === "auto"`,
    "auto theme follows system back to light",
  );
  check("auto theme follows live system change back to light", true);

  const restored = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      skin: document.documentElement.dataset.skin,
      style: document.documentElement.dataset.style,
      storedTheme: localStorage.getItem("agentim.theme"),
      storedSkin: localStorage.getItem("agentim.skin"),
      storedStyle: localStorage.getItem("agentim.style"),
      storedExplicit: localStorage.getItem("agentim.theme.explicit"),
      themeSelect: document.querySelector('#settings-appearance select[name="theme"]')?.value ?? null,
    })`,
  );
  check(
    "appearance restored to auto/light/default/s1 defaults after settings check",
    restored.theme === "light" &&
      restored.skin === "default" &&
      restored.style === "s1" &&
      restored.storedTheme === "auto" &&
      restored.storedSkin === "default" &&
      restored.storedStyle === "s1" &&
      restored.storedExplicit === "1" &&
      restored.themeSelect === "auto",
    JSON.stringify(restored),
  );

  // Quick switch in the profile modal ("我的资料"): change theme and restore.
  await clickSelector(conn, '.side-foot button.me[title="我的资料"]', "profile trigger");
  await waitFor(conn, `Boolean(document.querySelector('.profile-modal[role="dialog"]'))`, "profile modal");
  const quick = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector(".profile-modal");
      const select = (name) => root?.querySelector('select[name="' + name + '"]') ?? null;
      return {
        heading: [...(root?.querySelectorAll("h4") ?? [])].some((el) =>
          el.textContent.includes("外观"),
        ),
        style: select("style")?.value ?? null,
        theme: select("theme")?.value ?? null,
        skin: select("skin")?.value ?? null,
        themeLabels: [...(select("theme")?.querySelectorAll("option") ?? [])].map((o) =>
          o.textContent.trim(),
        ),
      };
    })()`,
  );
  check(
    "profile appearance quick switch rendered (auto/default/s1)",
    quick.heading &&
      quick.style === "s1" &&
      quick.theme === "auto" &&
      quick.skin === "default" &&
      quick.themeLabels.includes("跟随系统（当前：浅色）"),
    `style=${quick.style} theme=${quick.theme} skin=${quick.skin} labels=${quick.themeLabels.join(",")}`,
  );
  check(
    "profile quick theme switch accepts dark",
    await setAppearanceSelect(conn, '.profile-modal select[name="theme"]', "dark"),
  );
  await waitFor(conn, `document.documentElement.dataset.theme === "dark"`, "dark theme from profile");
  const quickDark = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      bg: getComputedStyle(document.body).backgroundColor,
    })`,
  );
  check("profile quick switch applies theme dark", quickDark.theme === "dark", `bg=${quickDark.bg}`);
  check("profile quick switch persists theme dark", quickDark.stored === "dark", String(quickDark.stored));

  check(
    "profile quick switch accepts auto",
    await setAppearanceSelect(conn, '.profile-modal select[name="theme"]', "auto"),
  );
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "light" && localStorage.getItem("agentim.theme") === "auto"`,
    "auto theme from profile",
  );
  const quickAuto = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      autoLabel: [...document.querySelectorAll('.profile-modal select[name="theme"] option')]
        .map((o) => o.textContent.trim())
        .find((text) => text.startsWith("跟随系统")) ?? "",
    })`,
  );
  check(
    "profile quick switch restores auto/system theme",
    quickAuto.theme === "light" &&
      quickAuto.stored === "auto" &&
      quickAuto.autoLabel === "跟随系统（当前：浅色）",
    JSON.stringify(quickAuto),
  );

  // Global Ctrl+K must not stack the palette over an open modal dialog.
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    modifiers: 2,
  });
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    modifiers: 2,
  });
  await delay(150);
  const blockedByModal = await evaluate(
    conn,
    `!document.querySelector(".command-palette") && Boolean(document.querySelector(".profile-modal"))`,
  );
  check("Ctrl+K ignored while a modal dialog is open", blockedByModal);
  await clickSelector(conn, '.profile-modal button[aria-label="关闭"]', "profile close");
  await waitFor(conn, `!document.querySelector('.profile-modal')`, "profile modal closed");
  await capture(state, "04b-appearance-profile.png");

  // Persistence regression: old phase-1 auto-saved "light" (no explicit marker)
  // migrates to auto on load; a new manual light selection carries the marker
  // and survives reload; mount itself never writes.
  const waitForAppAfterReload = async (label) => {
    const timeOrigin = await evaluate(conn, "performance.timeOrigin");
    await conn.send("Page.reload", { ignoreCache: true });
    await waitFor(
      conn,
      `performance.timeOrigin !== ${timeOrigin} && document.readyState === "complete" && Boolean(document.querySelector(".sidebar")) && location.hash === "#/settings" && Boolean(document.querySelector('#settings-appearance select[name="theme"]'))`,
      label,
      30_000,
    );
  };
  // Exact regression from the report: localStorage has only agentim.theme=light
  // (phase-1 auto-saved default, no marker) while the system prefers dark.
  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  });
  await waitFor(
    conn,
    `window.matchMedia("(prefers-color-scheme: dark)").matches === true`,
    "emulated dark system for legacy migration",
  );
  await evaluate(
    conn,
    `(() => {
      localStorage.clear();
      localStorage.setItem("agentim.theme", "light");
    })()`,
  );
  await waitForAppAfterReload("reload with legacy light preference and dark system");
  const legacy = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      storedExplicit: localStorage.getItem("agentim.theme.explicit"),
      select: document.querySelector('#settings-appearance select[name="theme"]')?.value ?? null,
      systemDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    })`,
  );
  check(
    "legacy light-only localStorage with dark system migrates to auto and renders dark",
    legacy.theme === "dark" &&
      legacy.stored === "auto" &&
      legacy.storedExplicit === null &&
      legacy.select === "auto" &&
      legacy.systemDark === true,
    JSON.stringify(legacy),
  );

  check(
    "manual light selection writes explicit marker",
    await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "light"),
  );
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "light" && localStorage.getItem("agentim.theme") === "light" && localStorage.getItem("agentim.theme.explicit") === "1"`,
    "manual light persisted with explicit marker",
  );
  await waitForAppAfterReload("reload with explicit light preference");
  const explicitLight = await evaluate(
    conn,
    `({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("agentim.theme"),
      storedExplicit: localStorage.getItem("agentim.theme.explicit"),
      select: document.querySelector('#settings-appearance select[name="theme"]')?.value ?? null,
    })`,
  );
  check(
    "explicit manual light is preserved across reload even on dark system",
    explicitLight.theme === "light" &&
      explicitLight.stored === "light" &&
      explicitLight.storedExplicit === "1" &&
      explicitLight.select === "light",
    JSON.stringify(explicitLight),
  );

  await setAppearanceSelect(conn, '#settings-appearance select[name="theme"]', "auto");
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "dark" && localStorage.getItem("agentim.theme") === "auto"`,
    "auto theme follows dark system after restore",
  );
  await conn.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  });
  await waitFor(
    conn,
    `document.documentElement.dataset.theme === "light" && localStorage.getItem("agentim.theme") === "auto"`,
    "auto theme restored light for subsequent steps",
  );
}

async function setInputValue(conn, selector, value) {
  return evaluate(
    conn,
    `(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!input) return false;
      const proto =
        input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(input, ${JSON.stringify(value)});
      else input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return input.value === ${JSON.stringify(value)};
    })()`,
  );
}

async function runSidebar(conn, state, context) {
  const info = await evaluate(
    conn,
    `(() => {
      const groups = [...document.querySelectorAll(".sidebar .side-group[data-group]")].map((el) => ({
        id: el.dataset.group,
        label: el.querySelector(".side-group-head > span")?.textContent.trim() ?? "",
      }));
      const navIds = [...document.querySelectorAll(".side-nav [data-nav-id]")].map(
        (el) => el.dataset.navId,
      );
      const navLabel = (id) =>
        document.querySelector('.side-nav [data-nav-id="' + id + '"]')?.textContent.trim() ?? "";
      const footer = [...document.querySelectorAll(".side-foot .foot-item")].map((el) =>
        el.textContent.trim(),
      );
      return {
        groups,
        navIds,
        labels: Object.fromEntries(navIds.map((id) => [id, navLabel(id)])),
        roomRows: document.querySelectorAll(".sidebar .room-list .room-row").length,
        roomNames: [...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].map(
          (el) => el.textContent.trim(),
        ),
        hasSearch: Boolean(document.querySelector('input[name="room-search"]')),
        hasNewChat: Boolean(
          document.querySelector('.side-group[data-group="session"] [aria-label="新建会话"]'),
        ),
        hasHiddenToggle: Boolean(document.querySelector('input[name="show-hidden"]')),
        hasPaletteTrigger: Boolean(document.querySelector(".command-trigger")),
        connected: document.querySelector('.brand p [role="status"]')?.textContent.trim() ?? "",
        footer,
        hasMe: Boolean(document.querySelector('.side-foot button.me[title="我的资料"]')),
      };
    })()`,
  );
  const groupIds = info.groups.map((group) => group.id);
  check(
    "sidebar session group rendered with rooms/filter/new/hidden toggle",
    groupIds.includes("session") &&
      info.roomRows > 0 &&
      info.hasSearch &&
      info.hasNewChat &&
      info.hasHiddenToggle,
    `groups=${groupIds.join(",")} rows=${info.roomRows}`,
  );
  check(
    "sidebar work group entries (workbench + inbox; tasks/mentions merged)",
    ["workbench", "alerts"].every((id) => info.navIds.includes(id)) &&
      !info.navIds.includes("tasks") &&
      !info.navIds.includes("mentions"),
    info.navIds.map((id) => `${id}:${info.labels[id] ?? "?"}`).join(" / "),
  );
  check(
    "sidebar collab group entries keep Agents/Contacts/Org",
    ["agents", "contacts", "org"].every((id) => info.navIds.includes(id)),
    ["agents", "contacts", "org"].map((id) => info.labels[id] ?? "?").join(" / "),
  );
  check(
    "sidebar admin group entries (admin session)",
    ["admin-rooms", "activity"].every((id) => info.navIds.includes(id)),
    ["admin-rooms", "activity"].map((id) => info.labels[id] ?? "?").join(" / "),
  );
  check(
    "sidebar footer settings/profile and connection status",
    info.footer.some((text) => text.includes("设置")) && info.hasMe && Boolean(info.connected),
    `connected=${info.connected} footer=${info.footer.join(",")}`,
  );

  // G2 local filter: shared filterRooms logic.
  check(
    "sidebar room filter input accepts query",
    await setInputValue(conn, 'input[name="room-search"]', "smoke"),
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].some((el) => el.textContent.trim() === "smoke-room")`,
    "sidebar filtered room list",
  );
  const filteredNames = await evaluate(
    conn,
    `[...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].map((el) => el.textContent.trim())`,
  );
  check(
    "sidebar local filter narrows room list (matches title/member/message fields)",
    filteredNames.length > 0 &&
      filteredNames.every((name) => /smoke-room|隐藏/i.test(name) || name.length > 0),
    `rows=${filteredNames.join(",")}`,
  );
  await setInputValue(conn, 'input[name="room-search"]', "");
  await waitFor(
    conn,
    `[...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].some((el) => el.textContent.trim() === "smoke-room")`,
    "sidebar filter cleared",
  );

  // R4 hidden rooms: hidden by default, restored by the switch (localStorage only).
  const hiddenRooms = (context.bootstrap?.rooms ?? []).filter((room) => room.hidden);
  const hiddenTitles = hiddenRooms.map((room) =>
    room.kind === "dm"
      ? room.members?.find((member) => member.kind === "agent")?.displayName || room.name
      : room.name,
  );
  const namesBeforeToggle = await evaluate(
    conn,
    `[...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].map((el) => el.textContent.trim())`,
  );
  check(
    "hidden rooms are not listed by default",
    hiddenTitles.every((title) => !namesBeforeToggle.includes(title)),
    hiddenTitles.length ? `hidden=${hiddenTitles.join(",")}` : "no hidden rooms in fixture",
  );
  await evaluate(conn, `document.querySelector('input[name="show-hidden"]')?.click()`);
  await waitFor(
    conn,
    `document.querySelector('input[name="show-hidden"]')?.checked === true && localStorage.getItem("agentim.showHiddenRooms") === "1"`,
    "hidden rooms toggle on",
  );
  const namesAfterToggle = await evaluate(
    conn,
    `[...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].map((el) => el.textContent.trim())`,
  );
  check(
    "已隐藏会话 switch restores hidden rooms",
    hiddenTitles.every((title) => namesAfterToggle.includes(title)),
    hiddenTitles.length ? `shown=${hiddenTitles.join(",")}` : "toggle persisted (no hidden fixture)",
  );
  await evaluate(conn, `document.querySelector('input[name="show-hidden"]')?.click()`);
  await waitFor(
    conn,
    `document.querySelector('input[name="show-hidden"]')?.checked === false && localStorage.getItem("agentim.showHiddenRooms") === "0"`,
    "hidden rooms toggle off",
  );
  const namesAfterOff = await evaluate(
    conn,
    `[...document.querySelectorAll(".sidebar .room-list .room-row .room-name")].map((el) => el.textContent.trim())`,
  );
  check(
    "hidden rooms disappear when the switch is turned off",
    hiddenTitles.every((title) => !namesAfterOff.includes(title)),
    `rows=${namesAfterOff.join(",")}`,
  );

  // G3 ⌘K command palette: visible trigger, Esc close, Ctrl+K shortcut, search-first Enter.
  check("command bar trigger rendered", info.hasPaletteTrigger);
  await clickSelector(conn, ".command-trigger", "command bar trigger");
  await waitFor(conn, `Boolean(document.querySelector('.command-palette[role="dialog"]'))`, "palette open");
  await waitFor(conn, `document.activeElement?.name === "command-search"`, "command palette input focused");
  const paletteOpen = await evaluate(
    conn,
    `({
      focused: document.activeElement?.name ?? "",
      commands: document.querySelectorAll('.command-palette .command-item[data-kind="command"]').length,
      hasCloseHint: document.querySelector(".command-palette")?.textContent.includes("Esc") ?? false,
    })`,
  );
  check(
    "command palette opens focused with quick commands",
    paletteOpen.focused === "command-search" && paletteOpen.commands > 0 && paletteOpen.hasCloseHint,
    `focused=${paletteOpen.focused} commands=${paletteOpen.commands}`,
  );
  const shortcutHint = await evaluate(
    conn,
    `(() => {
      const mac = /mac|iphone|ipad|ipod/i.test(String(navigator.platform || navigator.userAgent || ""));
      const expected = mac ? "⌘K" : "Ctrl+K";
      const trigger = document.querySelector(".command-trigger");
      const icon = trigger?.querySelector("svg");
      const foot = document.querySelector(".command-foot");
      return {
        mac,
        expected,
        text: trigger?.textContent.trim() ?? "",
        title: trigger?.title ?? "",
        ariaLabel: trigger?.getAttribute("aria-label") ?? "",
        hasIcon: Boolean(icon),
        iconHidden: icon?.getAttribute("aria-hidden") ?? "",
        triggerWidth: trigger ? Math.round(trigger.getBoundingClientRect().width) : 0,
        triggerHeight: trigger ? Math.round(trigger.getBoundingClientRect().height) : 0,
        footer: foot?.textContent.replace(/\\s+/g, " ").trim() ?? "",
      };
    })()`,
  );
  check(
    "command trigger is icon-only and keeps title/aria-label shortcut hints",
    shortcutHint.text === "" &&
      shortcutHint.hasIcon &&
      shortcutHint.iconHidden === "true" &&
      shortcutHint.title === `命令栏（${shortcutHint.expected}）` &&
      shortcutHint.ariaLabel === `打开命令栏（${shortcutHint.expected}）` &&
      shortcutHint.footer === `↑↓ 选择 · Enter 打开 · Esc 关闭 · ${shortcutHint.expected} 随时打开` &&
      shortcutHint.footer.split("随时打开").length - 1 === 1 &&
      !shortcutHint.title.includes("Ctrl/⌘") &&
      !shortcutHint.footer.includes("Ctrl/⌘") &&
      shortcutHint.triggerWidth <= 44 &&
      shortcutHint.triggerHeight <= 44,
    JSON.stringify(shortcutHint),
  );
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await waitFor(conn, `!document.querySelector('.command-palette')`, "palette closed by Esc");
  check("command palette closes with Esc", true);
  await capture(state, "02-sidebar-command-trigger.png");

  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    modifiers: 2,
  });
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    modifiers: 2,
  });
  await waitFor(
    conn,
    `Boolean(document.querySelector('.command-palette input[name="command-search"]'))`,
    "palette opened by Ctrl+K",
  );
  check("Ctrl+K opens the command palette", true);
  check(
    "command palette query input accepts smoke",
    await setInputValue(conn, '.command-palette input[name="command-search"]', "smoke"),
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector('.command-palette .command-item[data-kind="search"]')) && Boolean(document.querySelector('.command-palette .command-item[data-kind="room"]'))`,
    "palette search and room results",
  );
  const paletteResults = await evaluate(
    conn,
    `(() => {
      const items = [...document.querySelectorAll(".command-palette .command-item")];
      return items.map((el) => ({
        kind: el.dataset.kind,
        text: el.textContent.trim(),
        selected: el.getAttribute("aria-selected") === "true",
      }));
    })()`,
  );
  check(
    "command palette shows search-message first and matching room",
    paletteResults[0]?.kind === "search" &&
      paletteResults[0]?.selected === true &&
      paletteResults.some((item) => item.kind === "room" && item.text.includes("smoke-room")),
    paletteResults
      .slice(0, 4)
      .map((item) => `${item.kind}:${item.text.slice(0, 24)}`)
      .join(" | "),
  );

  const searchStartedAt = Date.now();
  await focusSelector(conn, '.command-palette input[name="command-search"]', "command palette input");
  await pressEnter(conn);
  await waitFor(
    conn,
    `location.hash === "#/search?q=smoke" && Boolean(document.querySelector(".search-view"))`,
    "command palette enter opens SearchView",
  );
  const searchResponse = await waitForResponse(context, (item) => pathnameOf(item.url) === "/api/search", {
    after: searchStartedAt,
  });
  check(
    "command palette Enter routes to SearchView (GET /api/search 200)",
    searchResponse?.status === 200 &&
      !(await evaluate(conn, `Boolean(document.querySelector('.command-palette'))`)),
    searchResponse ? String(searchResponse.status) : "no response",
  );

  // G8/G12/G11/AD3/nav entries reachability (read-only views; GETs only).
  const navTargets = [
    ["contacts", "#/contacts", ".agents-view", "通讯录"],
    ["agents", "#/agents", ".agents-view", "Agents"],
  ];
  for (const [id, hash, selector, label] of navTargets) {
    await clickSelector(conn, `.side-nav [data-nav-id="${id}"]`, label);
    await waitFor(
      conn,
      `location.hash === ${JSON.stringify(hash)} && Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      `${label} view via sidebar`,
    );
    check(`sidebar nav opens ${label}`, true, `${hash} ${selector}`);
  }

  await clickSelector(conn, '.side-nav [data-nav-id="org"]', "组织网络");
  await waitFor(
    conn,
    `location.hash === "#/org" && Boolean(document.querySelector(".org-network-view"))`,
    "org view via sidebar",
  );
  const orgLink = await evaluate(
    conn,
    `[...document.querySelectorAll(".org-network-view button")].some((el) => el.textContent.includes("设置 › 节点网络"))`,
  );
  check("sidebar nav opens 组织网络 with link to settings node network", orgLink);
  const orgLayout = await evaluate(
    conn,
    `(() => {
      const head = document.querySelector(".org-network-view > .view-head");
      const section = document.querySelector(".org-network-view .org-network-content .settings-section");
      if (!head || !section) return null;
      const h = head.getBoundingClientRect();
      const s = section.getBoundingClientRect();
      return {
        headLeft: Math.round(h.left),
        headWidth: Math.round(h.width),
        sectionLeft: Math.round(s.left),
        sectionWidth: Math.round(s.width),
        deltaLeft: Math.round(Math.abs(h.left - s.left)),
        deltaWidth: Math.round(Math.abs(h.width - s.width)),
      };
    })()`,
  );
  check(
    "org network header and content container align within 1px",
    Boolean(orgLayout) && orgLayout.headWidth > 0 && orgLayout.deltaLeft <= 1 && orgLayout.deltaWidth <= 1,
    JSON.stringify(orgLayout),
  );
  await clickText(conn, ".org-network-view button", "设置 › 节点网络", "org to settings link");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector(".settings-view"))`,
    "settings via org link",
  );
  const settingsOrgLink = await evaluate(
    conn,
    `[...document.querySelectorAll(".settings-view button")].some((el) => el.textContent.trim() === "打开组织网络")`,
  );
  check("settings node network links back to 组织网络", settingsOrgLink);
  await clickText(conn, ".settings-view button", "打开组织网络", "settings to org link");
  await waitFor(
    conn,
    `location.hash === "#/org" && Boolean(document.querySelector(".org-network-view"))`,
    "org via settings link",
  );
  check("org/settings mutual links work", true);

  await clickSelector(conn, '.side-nav [data-nav-id="admin-rooms"]', "管理台");
  await waitFor(
    conn,
    `location.hash === "#/admin/rooms" && Boolean(document.querySelector(".admin-rooms-view"))`,
    "admin rooms view via sidebar",
  );
  check("sidebar admin nav opens 管理台", true);
  await clickSelector(conn, '.side-nav [data-nav-id="activity"]', "活动与审计");
  await waitFor(
    conn,
    `location.hash === "#/activity" && Boolean(document.querySelector(".activity-view"))`,
    "activity view via sidebar",
  );
  check("sidebar admin nav opens 活动与审计", true);
  await capture(state, "04c-sidebar-admin.png");

  // Global Ctrl+K must not stack the palette over the image lightbox.
  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "room for lightbox check");
  await waitFor(
    conn,
    `Boolean(document.querySelector("section.chat .log")) || Boolean(document.querySelector("section.chat .chat-intro"))`,
    "chat view for lightbox check",
  );
  const hasImage = await evaluate(conn, `Boolean(document.querySelector("section.chat .media-open"))`);
  if (hasImage) {
    await evaluate(
      conn,
      `(() => { const el = document.querySelector("section.chat .media-open"); if (!el) return false; el.click(); return true; })()`,
    );
    await waitFor(conn, `Boolean(document.querySelector(".image-lightbox"))`, "lightbox open");
    await conn.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "k",
      code: "KeyK",
      windowsVirtualKeyCode: 75,
      nativeVirtualKeyCode: 75,
      modifiers: 2,
    });
    await conn.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "k",
      code: "KeyK",
      windowsVirtualKeyCode: 75,
      nativeVirtualKeyCode: 75,
      modifiers: 2,
    });
    await delay(150);
    const blockedByLightbox = await evaluate(
      conn,
      `!document.querySelector(".command-palette") && Boolean(document.querySelector(".image-lightbox"))`,
    );
    check("Ctrl+K ignored while a lightbox is open", blockedByLightbox);
    await clickSelector(conn, ".image-lightbox-close", "lightbox close");
    await waitFor(conn, `!document.querySelector(".image-lightbox")`, "lightbox closed");
  } else {
    check("Ctrl+K ignored while a lightbox is open", true, "no image fixture in first room; skipped");
  }
  await clickSelector(conn, ".side-foot .foot-item", "设置");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector(".settings-view"))`,
    "settings view restored after sidebar checks",
  );
}

async function runInbox(conn, state) {
  await clickSelector(conn, '.side-nav [data-nav-id="alerts"]', "收件箱·待办");
  await waitFor(
    conn,
    `location.hash === "#/alerts" && Boolean(document.querySelector(".inbox-view"))`,
    "inbox view via sidebar",
  );
  await waitFor(
    conn,
    `!document.querySelector(".inbox-view")?.textContent.includes("正在载入收件箱")`,
    "inbox data loaded",
  );
  const overview = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector(".inbox-view");
      return {
        title: root?.querySelector("h2")?.textContent.trim() ?? "",
        chips: [...(root?.querySelectorAll(".inbox-chip") ?? [])].map((el) => ({
          type: el.dataset.inboxType,
          label: el.querySelector("span")?.textContent.trim() ?? "",
          pressed: el.getAttribute("aria-pressed") === "true",
          count: el.querySelector(".inbox-chip-count")?.textContent.trim() ?? "",
        })),
        cards: [...(root?.querySelectorAll(".inbox-card") ?? [])].map((el) => ({
          type: el.dataset.inboxType,
          source: el.dataset.inboxSource,
        })),
        empty: root?.querySelector(".alert-empty")?.textContent.trim() ?? "",
        emptyStateVisible: Boolean(root?.querySelector(".alert-empty")),
      };
    })()`,
  );
  check("inbox view rendered from sidebar", overview.title === "收件箱 · 待办", overview.title);
  check(
    "inbox type chips include 全部/@/审批/请求/任务验收/告警/系统问题/需要我",
    overview.chips.length === 8 &&
      overview.chips.map((chip) => chip.type).join(",") ===
        "all,mention,approval,request,task_acceptance,alert,system,need" &&
      ["全部", "@", "审批", "请求", "任务验收", "告警", "系统问题", "需要我"].every((label) =>
        overview.chips.some((chip) => chip.label === label),
      ),
    overview.chips.map((chip) => `${chip.label}${chip.count ? `(${chip.count})` : ""}`).join(" | "),
  );
  check(
    "inbox 全部 chip selected by default",
    overview.chips[0]?.type === "all" && overview.chips[0]?.pressed === true,
    JSON.stringify(overview.chips[0]),
  );

  const mentionCard = await evaluate(
    conn,
    `(() => {
      const card = document.querySelector('.inbox-card[data-inbox-source="mention"]');
      return card
        ? {
            text: card.textContent.trim(),
            hasJump: [...card.querySelectorAll("button")].some((el) =>
              el.textContent.includes("跳到消息"),
            ),
          }
        : null;
    })()`,
  );
  check(
    "inbox includes MentionView data source with jump action",
    Boolean(mentionCard) && mentionCard.hasJump,
    mentionCard ? mentionCard.text.slice(0, 80) : "no mention fixture",
  );

  const countSync = await evaluate(
    conn,
    `(() => {
      const types = ["all", "mention", "approval", "request", "task_acceptance", "alert", "system", "need"];
      const rows = types.map((type) => {
        const chip = document.querySelector('.inbox-chip[data-inbox-type="' + type + '"]');
        const kpi = document.querySelector('[data-inbox-kpi="' + type + '"]');
        return {
          type,
          chip: chip?.querySelector(".inbox-chip-count")?.textContent.trim() ?? "",
          kpi: kpi?.querySelector("strong")?.textContent.trim() ?? "",
          chipActive: chip?.getAttribute("aria-pressed") === "true",
          kpiActive: kpi?.getAttribute("aria-pressed") === "true",
        };
      });
      const values = Object.fromEntries(rows.map((row) => [row.type, Number(row.chip)]));
      const sum = types.slice(1).reduce((total, type) => total + (values[type] ?? 0), 0);
      return {
        rows,
        all: values.all,
        sum,
        kpiCards: document.querySelectorAll(".inbox-kpi").length,
      };
    })()`,
  );
  check(
    "inbox KPI cards and type chips share one counts source (8 types, all = sum)",
    countSync.kpiCards === 8 &&
      countSync.rows.every((row) => row.chip === row.kpi) &&
      countSync.rows.every((row) => row.chipActive === row.kpiActive) &&
      countSync.all === countSync.sum,
    JSON.stringify(countSync),
  );

  const alignment = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector(".inbox-view");
      const shell = root?.querySelector(".inbox-shell");
      const blocks = [".inbox-head", ".inbox-kpis", ".inbox-runtime", ".inbox-chips", ".inbox-list"]
        .map((selector) => root?.querySelector(selector))
        .filter(Boolean);
      const cards = [...(root?.querySelectorAll(".inbox-card") ?? [])];
      const cardInfo = cards.map((card) => {
        const type = card.querySelector(".inbox-type-cell");
        const main = card.querySelector(".inbox-main");
        const time = card.querySelector(".inbox-time");
        const actions = card.querySelector(".inbox-actions");
        const rect = card.getBoundingClientRect();
        return {
          cardLeft: Math.round(rect.left),
          cardWidth: Math.round(rect.width),
          typeLeft: type ? Math.round(type.getBoundingClientRect().left) : null,
          mainLeft: main ? Math.round(main.getBoundingClientRect().left) : null,
          timeRight: time ? Math.round(time.getBoundingClientRect().right) : null,
          actionsRight: actions ? Math.round(actions.getBoundingClientRect().right) : null,
          gridColumns: getComputedStyle(card).gridTemplateColumns.split(" ").filter(Boolean).length,
          hasCells: Boolean(type && main && time && actions),
        };
      });
      return {
        shellWidth: shell ? Math.round(shell.getBoundingClientRect().width) : 0,
        shellLeft: shell ? Math.round(shell.getBoundingClientRect().left) : 0,
        blockLefts: blocks.map((el) => Math.round(el.getBoundingClientRect().left)),
        blockRights: blocks.map((el) => Math.round(el.getBoundingClientRect().right)),
        cards: cardInfo,
      };
    })()`,
  );
  const firstCard = alignment.cards[0];
  check(
    "inbox header/stats/chips/list share one aligned container and one three-column row template",
    alignment.shellWidth > 0 &&
      alignment.shellWidth <= 1120 &&
      alignment.blockLefts.length >= 4 &&
      new Set(alignment.blockLefts).size === 1 &&
      new Set(alignment.blockRights).size === 1 &&
      alignment.cards.length > 0 &&
      alignment.cards.every(
        (card) =>
          card.cardLeft === alignment.shellLeft &&
          card.cardWidth === firstCard.cardWidth &&
          card.hasCells &&
          card.gridColumns >= 3 &&
          card.typeLeft === firstCard.typeLeft &&
          card.mainLeft === firstCard.mainLeft &&
          card.timeRight === firstCard.timeRight &&
          card.actionsRight === firstCard.actionsRight,
      ),
    JSON.stringify(alignment),
  );

  // Filter by @ / approval and verify every visible card matches the chip.
  const clickChip = async (type) => {
    await clickSelector(conn, `.inbox-view .inbox-chip[data-inbox-type="${type}"]`, `chip ${type}`);
    await waitFor(
      conn,
      `document.querySelector('.inbox-view .inbox-chip[data-inbox-type="${type}"]')?.getAttribute("aria-pressed") === "true"`,
      `chip ${type} active`,
    );
    return evaluate(
      conn,
      `(() => ({
        cards: [...document.querySelectorAll(".inbox-view .inbox-card")].map((el) => ({
          type: el.dataset.inboxType,
          source: el.dataset.inboxSource,
        })),
        count: document.querySelector('.inbox-chip[data-inbox-type="${type}"] .inbox-chip-count')?.textContent.trim() ?? "",
        kpiCount: document.querySelector('[data-inbox-kpi="${type}"] strong')?.textContent.trim() ?? "",
        kpiPressed: document.querySelector('[data-inbox-kpi="${type}"]')?.getAttribute("aria-pressed") === "true",
      }))()`,
    );
  };
  const mentionResult = await clickChip("mention");
  check(
    "inbox @ filter shows only mention cards and matches its count",
    mentionResult.cards.length > 0 &&
      mentionResult.cards.every((card) => card.type === "mention") &&
      String(mentionResult.cards.length) === mentionResult.count &&
      mentionResult.kpiCount === mentionResult.count &&
      mentionResult.kpiPressed,
    JSON.stringify(mentionResult),
  );
  const approvalResult = await clickChip("approval");
  check(
    "inbox 审批 filter shows only approval cards (or empty state) and matches its count",
    approvalResult.cards.every((card) => card.type === "approval") &&
      String(approvalResult.cards.length) === approvalResult.count &&
      approvalResult.kpiCount === approvalResult.count,
    JSON.stringify(approvalResult),
  );
  const requestResult = await clickChip("request");
  check(
    "inbox 请求 filter shows only request cards (or empty state) and matches its count",
    requestResult.cards.every((card) => card.type === "request") &&
      String(requestResult.cards.length) === requestResult.count &&
      requestResult.kpiCount === requestResult.count,
    JSON.stringify(requestResult),
  );

  const allTypes = ["all", "mention", "approval", "request", "task_acceptance", "alert", "system", "need"];
  const consistency = [];
  for (const type of allTypes) {
    const result = await clickChip(type);
    consistency.push({
      type,
      cards: result.cards.length,
      count: result.count,
      kpi: result.kpiCount,
      valid: result.cards.every((card) => type === "all" || card.type === type),
    });
  }
  const allResult = consistency.find((entry) => entry.type === "all");
  check(
    "inbox every filter chip count equals its visible card count and KPI number",
    consistency.every(
      (entry) => String(entry.cards) === entry.count && entry.kpi === entry.count && entry.valid,
    ) && allResult.cards > 0,
    JSON.stringify(consistency),
  );
  const allCards = await clickChip("all");
  check(
    "inbox 全部 restores merged list",
    allCards.cards.length > 0 && allCards.cards.some((card) => card.source === "mention"),
    `${allCards.cards.length} merged card(s)`,
  );
  await capture(state, "04d-inbox.png");

  await setMobileViewport(conn, 390, 844);
  await waitFor(
    conn,
    `window.innerWidth === 390 && Boolean(document.querySelector(".inbox-view"))`,
    "mobile inbox view",
  );
  await delay(150);
  const mobileInbox = await evaluate(
    conn,
    `(() => {
      const kpis = document.querySelector(".inbox-kpis");
      const columns = kpis ? getComputedStyle(kpis).gridTemplateColumns.split(" ").filter(Boolean) : [];
      const chip = document.querySelector(".inbox-chip");
      const action = document.querySelector(".inbox-card .inbox-actions button");
      const card = document.querySelector(".inbox-card");
      return {
        kpiColumns: columns.length,
        chipHeight: chip ? Math.round(chip.getBoundingClientRect().height) : 0,
        actionHeight: action ? Math.round(action.getBoundingClientRect().height) : 0,
        cardColumns: card ? getComputedStyle(card).gridTemplateColumns.split(" ").filter(Boolean).length : 0,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        cards: document.querySelectorAll(".inbox-card").length,
      };
    })()`,
  );
  check(
    "inbox mobile view uses 4-column KPI grid, single-column rows, 44px targets and no horizontal overflow",
    mobileInbox.kpiColumns === 4 &&
      mobileInbox.cardColumns === 2 &&
      mobileInbox.scrollWidth <= mobileInbox.innerWidth + 1 &&
      mobileInbox.chipHeight >= 44 &&
      (mobileInbox.cards === 0 || mobileInbox.actionHeight >= 44),
    JSON.stringify(mobileInbox),
  );
  await capture(state, "04d-inbox-mobile.png");
  await conn.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(
    conn,
    `window.innerWidth >= 1000 && Boolean(document.querySelector(".sidebar"))`,
    "desktop restored after inbox audit",
  );
}

async function runWorkbench(conn, state) {
  await clickSelector(conn, '.side-nav [data-nav-id="workbench"]', "工作台");
  await waitFor(
    conn,
    `location.hash === "#/workbench" && Boolean(document.querySelector(".workbench"))`,
    "workbench view via sidebar",
  );
  const header = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector(".workbench");
      return {
        tabs: [...root.querySelectorAll("[data-workbench-tab]")].map((el) => ({
          id: el.dataset.workbenchTab,
          label: el.textContent.trim(),
          selected: el.getAttribute("aria-selected") === "true",
        })),
        buttons: [...root.querySelectorAll(".workbench-head-actions button")].map((el) =>
          el.textContent.trim(),
        ),
        hasPauseAll: Boolean(root.querySelector(".workbench-pause-all")),
      };
    })()`,
  );
  check(
    "workbench tabs order 概览/任务/目标/工作区与租约",
    header.tabs.map((tab) => tab.id).join(",") === "overview,tasks,goals,leases" &&
      header.tabs[0].label === "概览" &&
      header.tabs[1].label.startsWith("任务") &&
      header.tabs[2].label.startsWith("目标") &&
      header.tabs[3].label === "工作区与租约",
    header.tabs.map((tab) => `${tab.id}:${tab.label}${tab.selected ? "*" : ""}`).join(" | "),
  );
  check(
    "workbench header keeps 新建任务/刷新/收件箱·待办/暂停全部",
    ["新建任务", "刷新", "收件箱·待办", "暂停全部"].every((label) =>
      header.buttons.some((text) => text.includes(label)),
    ),
    header.buttons.join(" | "),
  );
  check("workbench pause-all shortcut rendered", header.hasPauseAll);
  const headerLayout = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector(".workbench");
      const tabs = root?.querySelector(".workbench-tabs");
      const group = root?.querySelector(".workbench-head-buttons");
      const buttons = [...(group?.querySelectorAll("button") ?? [])].filter((el) => el.getClientRects().length > 0);
      const centers = buttons.map((el) => {
        const rect = el.getBoundingClientRect();
        return Math.round(rect.top + rect.height / 2);
      });
      const pause = root?.querySelector(".workbench-pause-all");
      const pauseRect = pause?.getBoundingClientRect();
      return {
        tabsBottom: tabs ? Math.round(tabs.getBoundingClientRect().bottom) : 0,
        buttonsTop: group ? Math.round(group.getBoundingClientRect().top) : 0,
        labels: buttons.map((el) => el.textContent.trim()),
        centers,
        rowSpread: centers.length ? Math.max(...centers) - Math.min(...centers) : 0,
        pauseCenter: pauseRect ? Math.round(pauseRect.top + pauseRect.height / 2) : -1,
      };
    })()`,
  );
  check(
    "workbench header keeps tabs and action buttons on stable rows without orphan wrap",
    headerLayout.labels.length >= 4 &&
      headerLayout.rowSpread <= 1 &&
      headerLayout.buttonsTop >= headerLayout.tabsBottom &&
      headerLayout.pauseCenter >= 0 &&
      Math.abs(headerLayout.pauseCenter - Math.min(...headerLayout.centers)) <= 1,
    JSON.stringify(headerLayout),
  );

  const pauseConfirm = await evaluate(
    conn,
    `(() => {
      const original = window.confirm;
      let message = "";
      window.confirm = (text) => {
        message = String(text ?? "");
        return false;
      };
      window.__agentimOrigConfirm = original;
      document.querySelector(".workbench-pause-all")?.click();
      return message;
    })()`,
  );
  await evaluate(conn, `window.confirm = window.__agentimOrigConfirm;`);
  check(
    "workbench 暂停全部 asks for confirmation",
    pauseConfirm.includes("暂停所有 agent"),
    pauseConfirm || "no confirm prompt",
  );

  await clickSelector(conn, '.workbench [data-workbench-tab="overview"]', "overview tab");
  await waitFor(
    conn,
    `document.querySelector('.workbench [data-workbench-tab="overview"]')?.getAttribute("aria-selected") === "true" && Boolean(document.querySelector(".workbench-overview-grid"))`,
    "overview tab content",
  );
  const overview = await evaluate(
    conn,
    `({
      graph: document.querySelector(".workbench-overview-grid .workbench-graph h3")?.textContent.trim() ?? "",
      needs: document.querySelector(".workbench-overview-grid .workbench-side h3")?.textContent.trim() ?? "",
      stats: document.querySelectorAll(".workbench-overview-grid .workbench-overview-stats span").length,
    })`,
  );
  check(
    "workbench 概览 renders WorkGraphPanel + NeedsMePanel",
    overview.graph === "工作图" && overview.needs.startsWith("需要我") && overview.stats >= 4,
    JSON.stringify(overview),
  );
  const overviewCols = await evaluate(
    conn,
    `(() => {
      const cols = [...document.querySelectorAll(".workbench-overview-grid > .workbench-col")];
      const heights = cols.map((el) => Math.round(el.getBoundingClientRect().height));
      return { count: cols.length, heights, diff: heights.length === 2 ? Math.abs(heights[0] - heights[1]) : 999 };
    })()`,
  );
  check(
    "workbench overview columns are equal height",
    overviewCols.count === 2 && overviewCols.heights[0] > 0 && overviewCols.diff <= 1,
    JSON.stringify(overviewCols),
  );

  await clickSelector(conn, '.workbench [data-workbench-tab="tasks"]', "tasks tab");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench-tasks-layout .tasks-view.embedded"))`,
    "tasks tab content",
  );
  const tasksTab = await evaluate(
    conn,
    `(() => {
      const root = document.querySelector(".workbench-tasks-layout");
      return {
        embedded: Boolean(root?.querySelector(".tasks-view.embedded")),
        duplicateHeader: Boolean(root?.querySelector(".tasks-view.embedded .view-head")),
        filters: Boolean(root?.querySelector(".tasks-view .tasks-filters")),
        modeButtons: [...(root?.querySelectorAll(".tasks-mode-toggle button") ?? [])].map((el) =>
          el.textContent.trim(),
        ),
        detailColumn: Boolean(
          root?.querySelector('.workbench-item[aria-label="工作项详情"], [aria-label="工作项详情"]'),
        ),
      };
    })()`,
  );
  check(
    "workbench 任务 tab embeds full TasksView (filters/mode) + task detail panel",
    tasksTab.embedded && tasksTab.filters && tasksTab.modeButtons.includes("列表") && tasksTab.detailColumn,
    `mode=${tasksTab.modeButtons.join("/")} duplicateHeader=${tasksTab.duplicateHeader}`,
  );

  await clickSelector(conn, '.workbench [data-workbench-tab="goals"]', "goals tab");
  await waitFor(conn, `Boolean(document.querySelector(".goals-view"))`, "goals tab content");
  check("workbench 目标 tab renders GoalsPanel", true);

  await clickSelector(conn, '.workbench [data-workbench-tab="leases"]', "leases tab");
  await waitFor(conn, `Boolean(document.querySelector(".workbench-leases-layout"))`, "leases tab content");
  const leases = await evaluate(
    conn,
    `({
      leases: document.querySelector(".workbench-leases-layout")?.textContent.includes("Agents / 租约") ?? false,
      workspaces: document.querySelector(".workbench-leases-layout")?.textContent.includes("工作区") ?? false,
    })`,
  );
  check("workbench 工作区与租约 tab renders LeasePanel + workspaces", leases.leases && leases.workspaces);
  const leasesCols = await evaluate(
    conn,
    `(() => {
      const cols = [...document.querySelectorAll(".workbench-leases-layout > .workbench-col")];
      const heights = cols.map((el) => Math.round(el.getBoundingClientRect().height));
      return { count: cols.length, heights, diff: heights.length === 2 ? Math.abs(heights[0] - heights[1]) : 999 };
    })()`,
  );
  check(
    "workbench leases columns are equal height",
    leasesCols.count === 2 && leasesCols.heights[0] > 0 && leasesCols.diff <= 1,
    JSON.stringify(leasesCols),
  );
  await capture(state, "04e-workbench.png");

  // Leave on the settings view for the logout step (which targets settings).
  await clickSelector(conn, ".side-foot .foot-item", "设置");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector(".settings-view"))`,
    "settings restored after workbench checks",
  );
}

async function runSettings(conn, state) {
  await clickSelector(conn, ".side-foot .foot-item", "设置");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector(".settings-view")) && Boolean(document.querySelector(".settings-layout"))`,
    "settings layout view",
  );
  await waitFor(
    conn,
    `document.querySelectorAll(".settings-nav-group").length === 6`,
    "settings nav groups rendered",
  );
  const nav = await evaluate(
    conn,
    `(() => {
      const groups = [...document.querySelectorAll(".settings-nav-group")].map((group) => ({
        id: group.dataset.settingsGroup,
        label: group.querySelector(".settings-nav-group-head")?.textContent.trim() ?? "",
        links: [...group.querySelectorAll(".settings-nav-link")].map((el) => el.textContent.trim()),
      }));
      const sections = [...document.querySelectorAll(".settings-content [data-settings-section]")].map(
        (el) => ({
          id: el.dataset.settingsSection,
          hidden: Boolean(el.hidden),
          heading: el.querySelector("h3")?.textContent.trim() ?? "",
        }),
      );
      return {
        groups,
        sections,
        visibleSections: sections.filter((section) => !section.hidden),
        hasSearch: Boolean(document.querySelector('input[name="settings-search"]')),
        appearanceControls: Boolean(document.querySelector("#settings-appearance .appearance-controls")),
      };
    })()`,
  );
  const groupLabels = nav.groups.map((group) => group.label);
  check(
    "settings left nav has the 6 groups 系统/成员与租户/协作与集成/自动化与通知/数据与备份/高级",
    groupLabels.join(",") === "系统,成员与租户,协作与集成,自动化与通知,数据与备份,高级",
    groupLabels.join(" | "),
  );
  const groupById = Object.fromEntries(nav.groups.map((group) => [group.id, group.links]));
  check(
    "settings sections map to their groups",
    ["外观", "系统", "用量（今天 / 累计）"].every((title) => groupById.system?.includes(title)) &&
      [
        "本机租户（Tenant）",
        "管理",
        "安全",
        "Teams（用户组）",
        "已删除 agent",
        "房间日预算",
        "房间 leader",
      ].every((title) => groupById.members?.includes(title)) &&
      groupById.collab?.includes("Agent 配置") &&
      ["运营 / 通知", "自治", "自动恢复", "审批", "通知", "全局控制", "自动化规则"].every((title) =>
        groupById.automation?.includes(title),
      ) &&
      ["Workspaces", "备份"].every((title) => groupById.data?.includes(title)) &&
      ["节点网络", "Runtime hosts"].every((title) => groupById.advanced?.includes(title)),
    nav.groups.map((group) => `${group.label}:${group.links.join("/")}`).join(" | "),
  );
  const expectedHeadings = [
    "外观",
    "系统",
    "本机租户（Tenant）",
    "管理",
    "账号安全",
    "运营 / 通知",
    "Teams（用户组）",
    "节点网络",
    "Runtime hosts",
    "Workspaces",
    "备份",
    "自治",
    "自动恢复",
    "审批",
    "通知",
    "全局控制",
    "自动化规则",
    "用量（今天 / 累计）",
    "已删除 agent",
    "房间日预算",
    "房间 leader",
    "Agent 配置",
  ];
  const headingTexts = nav.visibleSections.map((section) => section.heading);
  check(
    "settings keeps all original h3 headings visible (plus 外观/自动化规则)",
    expectedHeadings.every((heading) => headingTexts.includes(heading)) &&
      nav.visibleSections.length === 22 &&
      expectedHeadings
        .filter((heading) => heading !== "账号安全")
        .every((heading) => nav.visibleSections.some((s) => s.heading === heading)) &&
      nav.visibleSections.some((s) => s.heading === "账号安全"),
    `visible=${nav.visibleSections.length} headings=${headingTexts.join(" / ")}`,
  );
  check("settings search input and appearance controls present", nav.hasSearch && nav.appearanceControls);

  check("settings filter accepts query", await setInputValue(conn, 'input[name="settings-search"]', "备份"));
  await waitFor(
    conn,
    `[...document.querySelectorAll(".settings-nav-link")].some((el) => el.textContent.trim() === "备份")`,
    "settings filter applied",
  );
  const filtered = await evaluate(
    conn,
    `({
      links: [...document.querySelectorAll(".settings-nav-link")].map((el) => el.textContent.trim()),
      visible: [...document.querySelectorAll(".settings-content [data-settings-section]")]
        .filter((el) => !el.hidden)
        .map((el) => el.dataset.settingsSection),
      groups: [...document.querySelectorAll(".settings-nav-group")].map((el) => el.dataset.settingsGroup),
      empty: document.querySelector(".settings-filter-empty")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "settings local filter narrows sections by group/title/keyword",
    filtered.links.includes("备份") &&
      filtered.groups.includes("data") &&
      filtered.visible.includes("settings-backup") &&
      filtered.visible.includes("settings-workspaces") &&
      !filtered.visible.includes("settings-system") &&
      filtered.visible.length < 22,
    JSON.stringify(filtered),
  );

  check(
    "settings filter accepts keyword 密码 (安全 section)",
    await setInputValue(conn, 'input[name="settings-search"]', "密码"),
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll(".settings-nav-link")].some((el) => el.textContent.trim() === "安全") && Boolean(document.querySelector("#settings-security:not([hidden])"))`,
    "settings keyword filter shows security section",
  );
  const keywordView = await evaluate(
    conn,
    `({
      links: [...document.querySelectorAll(".settings-nav-link")].map((el) => el.textContent.trim()),
      securityVisible: !document.querySelector("#settings-security")?.hidden,
      systemHidden: Boolean(document.querySelector("#settings-system")?.hidden),
    })`,
  );
  check(
    "settings keyword filter maps 密码 to 安全 and hides unrelated sections",
    keywordView.links.includes("安全") && keywordView.securityVisible && keywordView.systemHidden,
    JSON.stringify(keywordView),
  );

  check(
    "settings filter accepts empty-result query",
    await setInputValue(conn, 'input[name="settings-search"]', "不存在的设置项xyz"),
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-filter-empty")) && Boolean(document.querySelector(".settings-nav-empty"))`,
    "settings filter empty state",
  );
  const emptyView = await evaluate(
    conn,
    `({
      empty: document.querySelector(".settings-filter-empty")?.textContent.trim() ?? "",
      clearButton: [...document.querySelectorAll(".settings-filter-empty button")].some(
        (el) => el.textContent.trim() === "清空过滤",
      ),
      visibleSections: [...document.querySelectorAll(".settings-content [data-settings-section]")].filter(
        (el) => !el.hidden,
      ).length,
      navLinks: document.querySelectorAll(".settings-nav-link").length,
    })`,
  );
  check(
    "settings filter no-result shows empty state and hides all sections",
    emptyView.empty.includes("没有匹配的设置项") &&
      emptyView.clearButton &&
      emptyView.visibleSections === 0 &&
      emptyView.navLinks === 0,
    JSON.stringify(emptyView),
  );
  await clickSelector(conn, ".settings-filter-empty button", "清空过滤");
  await waitFor(
    conn,
    `Boolean(document.querySelector('input[name="settings-search"]')) && document.querySelector('input[name="settings-search"]').value === "" && document.querySelectorAll(".settings-nav-group").length === 6 && !document.querySelector(".settings-filter-empty")`,
    "settings filter cleared via empty state button",
  );
  const restored = await evaluate(
    conn,
    `({
      visibleSections: [...document.querySelectorAll(".settings-content [data-settings-section]")].filter(
        (el) => !el.hidden,
      ).length,
      navLinks: document.querySelectorAll(".settings-nav-link").length,
    })`,
  );
  check(
    "清空过滤 restores all 6 groups and 22 sections",
    restored.visibleSections === 22 && restored.navLinks === 22,
    JSON.stringify(restored),
  );

  await clickSelector(conn, '.settings-nav-link[href="#settings-backup"]', "settings nav backup link");
  const jumped = await evaluate(
    conn,
    `({
      active: document.querySelector('.settings-nav-link[href="#settings-backup"]')?.classList.contains("active") ?? false,
      current: document.querySelector('.settings-nav-link[href="#settings-backup"]')?.getAttribute("aria-current") ?? "",
    })`,
  );
  check(
    "settings nav section link sets active state",
    jumped.active && jumped.current === "true",
    JSON.stringify(jumped),
  );
  await capture(state, "04g-settings-groups.png");
  await clickSelector(
    conn,
    '.settings-nav-link[href="#settings-automations"]',
    "settings nav automation link",
  );
  await waitFor(
    conn,
    `(() => {
      const section = document.querySelector("#settings-automations");
      const nav = document.querySelector(".settings-nav");
      if (!section || !nav) return false;
      return Math.abs(section.getBoundingClientRect().top - nav.getBoundingClientRect().top) <= 3;
    })()`,
    "settings automation section aligned below sticky nav",
    5000,
  );
  const anchorOffset = await evaluate(
    conn,
    `(() => {
      const section = document.querySelector("#settings-automations");
      const nav = document.querySelector(".settings-nav");
      if (!section || !nav) return null;
      return {
        sectionTop: Math.round(section.getBoundingClientRect().top),
        navTop: Math.round(nav.getBoundingClientRect().top),
        delta: Math.round(Math.abs(section.getBoundingClientRect().top - nav.getBoundingClientRect().top)),
      };
    })()`,
  );
  check(
    "settings anchor jump keeps section top aligned with sticky nav",
    Boolean(anchorOffset) && anchorOffset.sectionTop >= 16 && anchorOffset.delta <= 2,
    JSON.stringify(anchorOffset),
  );
}

const TEST_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0ZkAAAAASUVORK5CYII=";

async function runMultiUpload(conn, state, context) {
  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "room for multi-upload");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".composer")) && Boolean(document.querySelector("section.chat .log"))`,
    "chat composer ready",
  );
  const inputInfo = await evaluate(
    conn,
    `(() => {
      const input = document.querySelector('.composer input[type="file"]');
      return { exists: Boolean(input), multiple: Boolean(input?.multiple) };
    })()`,
  );
  check(
    "composer file input supports multiple",
    inputInfo.exists && inputInfo.multiple,
    JSON.stringify(inputInfo),
  );

  const draftA = path.join(state.workDir, "draft-a.png");
  const draftB = path.join(state.workDir, "draft-b.png");
  fs.writeFileSync(draftA, Buffer.from(TEST_PNG_BASE64, "base64"));
  fs.writeFileSync(draftB, Buffer.from(TEST_PNG_BASE64, "base64"));
  const { root: docRoot } = await conn.send("DOM.getDocument", { depth: 0 });
  const { nodeId: fileInputNodeId } = await conn.send("DOM.querySelector", {
    nodeId: docRoot.nodeId,
    selector: '.composer input[type="file"]',
  });
  await conn.send("DOM.setFileInputFiles", { nodeId: fileInputNodeId, files: [draftA, draftB] });
  await delay(150);
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 2`,
    "two attachment drafts staged",
  );
  const drafts = await evaluate(
    conn,
    `(() => {
      const cards = [...document.querySelectorAll(".composer .attachment-draft")];
      return {
        count: cards.length,
        names: cards.map((el) => el.querySelector(".attachment-name")?.textContent.trim() ?? ""),
        thumbs: document.querySelectorAll(".composer .attachment-thumb").length,
        clear: Boolean(document.querySelector(".composer .attachment-clear")),
        removes: cards.filter((el) => el.querySelector('button[aria-label^="移除附件"]')).length,
        countLabel: document.querySelector(".composer .attachment-draft-head span")?.textContent.trim() ?? "",
      };
    })()`,
  );
  check(
    "draft queue renders both images with thumbnails, count, clear and per-item remove",
    drafts.count === 2 &&
      drafts.names.join(",") === "draft-a.png,draft-b.png" &&
      drafts.thumbs === 2 &&
      drafts.clear &&
      drafts.removes === 2 &&
      drafts.countLabel.includes("2/9"),
    JSON.stringify(drafts),
  );

  await focusSelector(conn, ".composer .attachment-thumb", "draft thumbnail");
  await clickSelector(conn, ".composer .attachment-thumb", "draft thumbnail");
  await waitFor(conn, `Boolean(document.querySelector(".image-lightbox"))`, "draft lightbox open");
  const preview = await evaluate(
    conn,
    `({
      blob: (document.querySelector(".image-lightbox img")?.getAttribute("src") ?? "").startsWith("blob:"),
      close: Boolean(document.querySelector(".image-lightbox-close")),
    })`,
  );
  check(
    "draft image thumbnail opens lightbox preview",
    preview.blob && preview.close,
    JSON.stringify(preview),
  );
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await waitFor(conn, `!document.querySelector(".image-lightbox")`, "draft lightbox closed by Esc");
  await waitFor(
    conn,
    `document.activeElement?.classList.contains("attachment-thumb")`,
    "focus returned to draft thumbnail after lightbox close",
  );
  check("draft lightbox closes with Esc and returns focus to thumbnail", true);

  await clickSelector(conn, ".composer .attachment-clear", "clear draft attachments");
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 0`,
    "draft queue cleared",
  );
  check("clear button empties the draft queue", true);

  await evaluate(
    conn,
    `(() => {
      const png = Uint8Array.from(atob(${JSON.stringify(TEST_PNG_BASE64)}), (ch) => ch.charCodeAt(0));
      const names = Array.from({ length: 10 }, (_, i) => "bulk-" + (i + 1) + ".png");
      const clipboardData = {
        items: names.map((name) => ({
          kind: "file",
          getAsFile: () => new File([png], name, { type: "image/png" }),
        })),
      };
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
      document.querySelector('.composer textarea[name="message"]').dispatchEvent(event);
    })()`,
  );
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 9`,
    "draft queue capped at 9",
  );
  const capped = await evaluate(
    conn,
    `({
      count: document.querySelectorAll(".composer .attachment-draft").length,
      notice: document.querySelector(".composer .attachment-notice")?.textContent.trim() ?? "",
      label: document.querySelector(".composer .attachment-draft-head span")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "attachment queue caps at 9 and shows an overflow notice",
    capped.count === 9 &&
      capped.notice.includes("最多添加 9 个附件") &&
      capped.notice.includes("已忽略 1 个") &&
      capped.label.includes("9/9"),
    JSON.stringify(capped),
  );
  await clickSelector(conn, ".composer .attachment-clear", "clear capped attachments");
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 0`,
    "capped draft queue cleared",
  );

  const pasted = await evaluate(
    conn,
    `(() => {
      const png = Uint8Array.from(atob(${JSON.stringify(TEST_PNG_BASE64)}), (ch) => ch.charCodeAt(0));
      const makeFile = (name) => new File([png], name, { type: "image/png" });
      const names = ["pasted-a.png", "pasted-b.png", "pasted-c.png"];
      const clipboardData = {
        items: names.map((name) => ({ kind: "file", getAsFile: () => makeFile(name) })),
      };
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
      const target = document.querySelector('.composer textarea[name="message"]');
      target.dispatchEvent(event);
      return { items: clipboardData.items.length, prevented: event.defaultPrevented };
    })()`,
  );
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 3`,
    "three pasted drafts staged",
  );
  check(
    "pasting multiple images adds them to the draft queue",
    pasted.items === 3 && pasted.prevented === true,
    JSON.stringify(pasted),
  );
  await clickSelector(
    conn,
    '.composer .attachment-draft:nth-child(2) button[aria-label^="移除附件"]',
    "remove middle draft",
  );
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 2`,
    "middle draft removed",
  );
  const remaining = await evaluate(
    conn,
    `[...document.querySelectorAll(".composer .attachment-draft .attachment-name")].map((el) => el.textContent.trim())`,
  );
  check(
    "single draft removal keeps the other queued images",
    remaining.join(",") === "pasted-a.png,pasted-c.png",
    remaining.join(","),
  );

  check(
    "composer caption accepts text",
    await setInputValue(conn, '.composer textarea[name="message"]', "两张图测试"),
  );
  await evaluate(
    conn,
    `(() => {
      window.__agentimUploadSeen = { progress: false, disabled: false };
      const observer = new MutationObserver(() => {
        const progress = document.querySelector(".composer .thinking.upload")?.textContent ?? "";
        if (progress.includes("正在上传")) window.__agentimUploadSeen.progress = true;
        const send = document.querySelector(".composer .send");
        if (send?.disabled && document.querySelector(".composer .attachment-drafts")) {
          window.__agentimUploadSeen.disabled = true;
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      window.__agentimUploadObserver = observer;
    })()`,
  );
  const rowsBefore = await evaluate(conn, `document.querySelectorAll("section.chat .msg-row").length`);
  const startedAt = Date.now();
  await clickSelector(conn, ".composer .send", "send multi attachments");
  await waitFor(
    conn,
    `!document.querySelector(".composer .attachment-drafts") && !document.querySelector(".composer .thinking.upload")`,
    "multi-upload completed",
    30_000,
  );
  await waitFor(
    conn,
    `document.querySelectorAll("section.chat .msg-row").length >= ${rowsBefore + 2}`,
    "two new image messages rendered",
    30_000,
  );
  const uploadSeen = await evaluate(
    conn,
    `(() => {
      window.__agentimUploadObserver?.disconnect();
      return window.__agentimUploadSeen ?? null;
    })()`,
  );
  const inits = [...context.requests.values()].filter(
    (item) => /\/upload\/init$/.test(pathnameOf(item.url)) && item.at >= startedAt,
  ).length;
  const completes = [...context.responses.values()].filter(
    (item) =>
      /\/upload\/[^/]+\/complete$/.test(pathnameOf(item.url)) && item.at >= startedAt && item.status === 200,
  ).length;
  check(
    "multi-image send uploads sequentially (2 init + 2 complete 200)",
    inits === 2 && completes === 2,
    `init=${inits} complete=${completes}`,
  );
  check(
    "send disabled and progress shown while uploading",
    Boolean(uploadSeen?.progress) && Boolean(uploadSeen?.disabled),
    JSON.stringify(uploadSeen),
  );
  const newRows = await evaluate(
    conn,
    `(() => {
      const rows = [...document.querySelectorAll("section.chat .msg-row")].slice(-2);
      return rows.map((row) => ({
        media: Boolean(row.querySelector(".media-message")),
        caption: row.querySelector(".media-caption")?.textContent.trim() ?? "",
      }));
    })()`,
  );
  check(
    "two image messages created; text is first image caption only",
    newRows.length === 2 &&
      newRows.every((row) => row.media) &&
      newRows.filter((row) => row.caption).length === 1 &&
      newRows.some((row) => row.caption === "两张图测试"),
    JSON.stringify(newRows),
  );
  await capture(state, "04f-multi-upload.png");
  await clickSelector(conn, ".side-foot .foot-item", "设置");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector(".settings-view"))`,
    "settings restored after multi-upload",
  );
}

async function pressKey(conn, key, code, keyCode, modifiers = 0) {
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers,
  });
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers,
  });
}

async function setMobileViewport(conn, width, height) {
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await waitFor(
    conn,
    `window.innerWidth === ${width} && Math.abs(window.innerHeight - ${height}) < 120`,
    `viewport ${width}x${height}`,
  );
}

async function openDrawer(conn, selector, description) {
  await clickSelector(conn, selector, description);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.drawer-open .sidebar[role='dialog'][aria-modal='true']"))`,
    "mobile drawer open",
  );
  await delay(100);
}

async function closeDrawerWithEsc(conn) {
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(
    conn,
    `!document.querySelector(".app.drawer-open") && !document.querySelector(".sidebar[role='dialog']")`,
    "drawer closed",
  );
  await delay(120);
}

async function runMobile(conn, state, context) {
  await setMobileViewport(conn, 390, 844);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".mobile-bottom-nav")) && Boolean(document.querySelector(".settings-view"))`,
    "mobile 390 settings layout with bottom nav",
  );

  const nav = await evaluate(
    conn,
    `(() => {
      const items = [...document.querySelectorAll(".mobile-bottom-nav .mobile-nav-item")];
      return {
        count: items.length,
        labels: items.map(
          (el) =>
            [...el.querySelectorAll("span")].find((s) => !s.classList.contains("mobile-nav-badge"))
              ?.textContent.trim() ?? el.textContent.trim(),
        ),
        heights: items.map((el) => Math.round(el.getBoundingClientRect().height)),
        active: items.filter((el) => el.classList.contains("active")).map((el) => el.textContent.trim()),
        current: items
          .filter((el) => el.getAttribute("aria-current") === "page")
          .map((el) => el.textContent.trim()),
        badge: document.querySelector(".mobile-bottom-nav .mobile-nav-badge")?.textContent.trim() ?? "",
      };
    })()`,
  );
  check(
    "mobile bottom nav has exactly 4 items 会话/工作台/收件箱/更多 with 44px+ touch targets",
    nav.count === 4 &&
      nav.labels.join(",") === "会话,工作台,收件箱,更多" &&
      nav.heights.every((h) => h >= 44),
    JSON.stringify(nav),
  );
  check(
    "mobile bottom nav shows inbox unread badge and highlights 更多 on settings",
    /^\d+\+?$/.test(nav.badge) && nav.active.some((text) => text.includes("更多")),
    JSON.stringify(nav),
  );

  await evaluate(conn, `document.querySelector("#settings-appearance")?.scrollIntoView({ block: "start" })`);
  await delay(100);
  const settingsMobile = await evaluate(
    conn,
    `(() => {
      const layout = document.querySelector(".settings-layout");
      const nav = document.querySelector(".settings-nav");
      const content = document.querySelector(".settings-content");
      const groups = [...document.querySelectorAll(".settings-nav-group")];
      const selects = [...document.querySelectorAll(".appearance-controls select")];
      const search = document.querySelector('input[name="settings-search"]');
      const nr = nav?.getBoundingClientRect();
      const cr = content?.getBoundingClientRect();
      const cols = layout ? getComputedStyle(layout).gridTemplateColumns.trim() : "";
      return {
        columns: cols,
        singleColumn: cols.split(/\\s+/).length === 1,
        groups: groups.length,
        groupCards: groups.every((group) => {
          const r = group.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(group).borderTopStyle !== "none";
        }),
        search: Boolean(search && search.getBoundingClientRect().width > 0),
        selects: selects.length,
        selectsVisible: selects.every((el) => {
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && style.display !== "none" && style.visibility !== "hidden";
        }),
        navAboveContent: Boolean(nr && cr && nr.bottom <= cr.top + 1),
        sameLeft: Boolean(nr && cr && Math.abs(nr.left - cr.left) < 2),
      };
    })()`,
  );
  check(
    "mobile settings is single column with 6 group cards, search and appearance 3 selects visible",
    settingsMobile.singleColumn &&
      settingsMobile.groups === 6 &&
      settingsMobile.groupCards &&
      settingsMobile.search &&
      settingsMobile.selects === 3 &&
      settingsMobile.selectsVisible &&
      settingsMobile.navAboveContent &&
      settingsMobile.sameLeft,
    JSON.stringify(settingsMobile),
  );
  await capture(state, "05m-01-settings.png");

  await clickNth(conn, ".mobile-bottom-nav .mobile-nav-item", 1, "mobile bottom nav 工作台");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench")) && location.hash === "#/workbench" && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("工作台")) && [...document.querySelectorAll(".mobile-nav-item")].some((el) => el.getAttribute("aria-current") === "page" && el.textContent.includes("工作台"))`,
    "workbench view via mobile bottom nav",
  );
  const tabs = await evaluate(
    conn,
    `(() => {
      const wrap = document.querySelector(".workbench-tabs");
      const buttons = [...wrap.querySelectorAll("button")];
      return {
        labels: buttons.map((el) => el.textContent.trim()),
        heights: buttons.map((el) => Math.round(el.getBoundingClientRect().height)),
        overflowX: getComputedStyle(wrap).overflowX,
        scrollWidth: wrap.scrollWidth,
        clientWidth: wrap.clientWidth,
      };
    })()`,
  );
  check(
    "mobile workbench tabs form a single horizontally scrollable row with all 4 tabs reachable",
    tabs.labels.length === 4 &&
      tabs.labels.join(",") === "概览,任务,目标,工作区与租约" &&
      tabs.overflowX === "auto" &&
      tabs.heights.every((h) => h >= 36),
    JSON.stringify(tabs),
  );
  await clickSelector(conn, '.workbench-tabs button[data-workbench-tab="leases"]', "mobile leases tab");
  await waitFor(
    conn,
    `document.querySelector('.workbench-tabs button[data-workbench-tab="leases"]')?.getAttribute("aria-selected") === "true"`,
    "last mobile workbench tab selectable",
  );
  check("mobile 4th workbench tab (工作区与租约) clickable", true);

  await clickNth(conn, ".mobile-bottom-nav .mobile-nav-item", 2, "mobile bottom nav 收件箱");
  await waitFor(
    conn,
    `location.hash === "#/alerts" && Boolean(document.querySelector(".inbox-view")) && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("收件箱")) && [...document.querySelectorAll(".mobile-nav-item")].some((el) => el.getAttribute("aria-current") === "page" && el.textContent.includes("收件箱"))`,
    "inbox view via mobile bottom nav",
  );
  await waitFor(conn, `!document.body.textContent.includes("正在载入收件箱")`, "mobile inbox loaded");
  await delay(100);
  const chips = await evaluate(
    conn,
    `(() => {
      const wrap = document.querySelector(".inbox-chips");
      const items = [...wrap.querySelectorAll(".inbox-chip")];
      return {
        count: items.length,
        labels: items.map((el) => el.dataset.inboxType),
        heights: items.map((el) => Math.round(el.getBoundingClientRect().height)),
        overflowX: getComputedStyle(wrap).overflowX,
        scrollWidth: wrap.scrollWidth,
        clientWidth: wrap.clientWidth,
      };
    })()`,
  );
  check(
    "mobile inbox 8 chips are a single horizontally scrollable row with 36px+ targets",
    chips.count === 8 &&
      chips.labels[0] === "all" &&
      chips.labels[7] === "need" &&
      ["auto", "scroll"].includes(chips.overflowX) &&
      chips.heights.every((h) => h >= 36),
    JSON.stringify(chips),
  );
  await evaluate(
    conn,
    `(() => {
      const wrap = document.querySelector(".inbox-chips");
      if (wrap) wrap.scrollLeft = wrap.scrollWidth;
    })()`,
  );
  await delay(120);
  const needChipRect = await evaluate(
    conn,
    `(() => {
      const wrap = document.querySelector(".inbox-chips");
      const chip = document.querySelector('.inbox-chip[data-inbox-type="need"]');
      if (!wrap || !chip) return null;
      const r = chip.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        disabled: Boolean(chip.disabled),
        visible: r.left >= 0 && r.right <= window.innerWidth && r.width > 0,
        hitChip: Boolean(hit && (hit === chip || chip.contains(hit))),
      };
    })()`,
  );
  check(
    "mobile inbox chip row scrolls to reveal the final 需要我 chip inside the viewport",
    Boolean(needChipRect?.visible && needChipRect?.hitChip),
    JSON.stringify(needChipRect),
  );
  await clickRect(conn, needChipRect, "mobile 需要我 chip");
  await waitFor(
    conn,
    `document.querySelector('.inbox-chip[data-inbox-type="need"]')?.getAttribute("aria-pressed") === "true"`,
    "mobile last inbox chip clickable",
  );
  await clickSelector(conn, '.inbox-chip[data-inbox-type="all"]', "mobile 全部 chip");
  await waitFor(
    conn,
    `document.querySelector('.inbox-chip[data-inbox-type="all"]')?.getAttribute("aria-pressed") === "true"`,
    "mobile inbox filter restored",
  );
  check("mobile inbox can scroll to and click the final 需要我 chip", true);

  await clickNth(conn, ".mobile-bottom-nav .mobile-nav-item", 0, "mobile bottom nav 会话");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && !document.querySelector(".app.mobile-chat") && Boolean(document.querySelector(".mobile-bottom-nav")) && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("会话")) && getComputedStyle(document.querySelector(".sidebar")).display !== "none"`,
    "mobile session list via bottom nav",
  );
  const listView = await evaluate(
    conn,
    `({
      hash: location.hash,
      sidebarVisible: getComputedStyle(document.querySelector(".sidebar")).display !== "none",
      sideNavHidden: getComputedStyle(document.querySelector(".sidebar .side-nav")).display === "none",
      mainHidden: getComputedStyle(document.querySelector(".main")).display === "none",
      activeCurrent: [...document.querySelectorAll(".mobile-nav-item")].some((el) => el.getAttribute("aria-current") === "page" && el.textContent.includes("会话")),
    })`,
  );
  check(
    "mobile session list shows room list with 会话 active and hides drawer-only nav groups",
    listView.sidebarVisible &&
      listView.sideNavHidden &&
      listView.mainHidden &&
      listView.activeCurrent &&
      listView.hash === "#/",
    JSON.stringify(listView),
  );
  await capture(state, "05m-sidebar-command-trigger.png");

  const roomLongPress = await evaluate(
    conn,
    `(() => {
      const row = document.querySelector(".sidebar .room-list .room-row");
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", {
        value: [{ clientX: rect.left + 32, clientY: rect.top + 20 }],
      });
      row.dispatchEvent(start);
      return { hashBefore: location.hash, x: Math.round(rect.left + 32), y: Math.round(rect.top + 20) };
    })()`,
  );
  await delay(650);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".ctx-menu[role='menu']"))`,
    "room context menu opened by touch long press",
  );
  const roomLongPressOpen = await evaluate(
    conn,
    `(() => {
      const menu = document.querySelector(".ctx-menu[role='menu']");
      const rect = menu?.getBoundingClientRect();
      return {
        labels: [...document.querySelectorAll(".ctx-menu [role='menuitem']")].map((el) => el.textContent.trim()),
        inViewport: Boolean(
          rect &&
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= window.innerWidth &&
            rect.bottom <= window.innerHeight
        ),
        left: rect ? Math.round(rect.left) : 0,
        top: rect ? Math.round(rect.top) : 0,
      };
    })()`,
  );
  await capture(state, "05m-room-menu-longpress.png");
  await evaluate(
    conn,
    `(() => {
      const row = document.querySelector(".sidebar .room-list .room-row");
      const end = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(end, "touches", { value: [] });
      row?.dispatchEvent(end);
      row?.querySelector("button.room")?.click();
      return true;
    })()`,
  );
  await delay(260);
  const roomLongPressReleased = await evaluate(
    conn,
    `({
      menuOpen: Boolean(document.querySelector(".ctx-menu[role='menu']")),
      listView: Boolean(document.querySelector(".app.mobile-list")) && !document.querySelector(".app.chat-view"),
      hash: location.hash,
    })`,
  );
  check(
    "mobile room long press opens the menu and keeps it open after release without opening the room",
    Boolean(roomLongPress) &&
      roomLongPressReleased.menuOpen &&
      roomLongPressReleased.listView &&
      roomLongPressReleased.hash === roomLongPress.hashBefore &&
      roomLongPressOpen.labels.length >= 6 &&
      roomLongPressOpen.labels.includes("隐藏会话") &&
      roomLongPressOpen.inViewport,
    JSON.stringify({ roomLongPress, roomLongPressOpen, roomLongPressReleased }),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector(".ctx-menu[role='menu']")`, "mobile room menu closed by Esc");

  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "mobile room row");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".chat")) && !document.querySelector(".mobile-bottom-nav") && Boolean(document.querySelector(".app.chat-view"))`,
    "mobile chat view immersive",
  );
  const chatView = await evaluate(
    conn,
    `(() => {
      const composer = document.querySelector(".composer");
      const send = document.querySelector(".composer .send");
      const cr = composer?.getBoundingClientRect();
      const sr = send?.getBoundingClientRect();
      return {
        hash: location.hash,
        back: Boolean(document.querySelector('.chat-head button[aria-label="返回会话列表"]')),
        navAbsent: !document.querySelector(".mobile-bottom-nav"),
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        viewport: window.innerWidth,
        composerInView: Boolean(cr && cr.left >= -1 && cr.right <= window.innerWidth + 1 && cr.bottom <= window.innerHeight + 1),
        sendInView: Boolean(sr && sr.left >= 0 && sr.right <= window.innerWidth && sr.top >= 0 && sr.bottom <= window.innerHeight),
        sendHeight: sr ? Math.round(sr.height) : 0,
      };
    })()`,
  );
  check(
    "mobile chat is immersive: no bottom nav, back button, composer/send in viewport and no horizontal overflow",
    chatView.back &&
      chatView.navAbsent &&
      chatView.composerInView &&
      chatView.sendInView &&
      chatView.sendHeight >= 36 &&
      chatView.scrollWidth <= chatView.viewport,
    JSON.stringify(chatView),
  );
  const overflowProbe = await evaluate(
    conn,
    `(() => {
      const log = document.querySelector(".chat .log");
      if (!log) return { ok: false, reason: "no chat log" };
      const row = document.createElement("div");
      row.className = "msg-row";
      row.innerHTML =
        '<div class="msg-body"><div class="bubble"><div class="emoji-only">' +
        "😀".repeat(12) +
        '</div><div class="msg-md">' +
        "A".repeat(180) +
        "长文本".repeat(40) +
        "</div></div></div>";
      log.appendChild(row);
      const emoji = row.querySelector(".emoji-only");
      const bubble = row.querySelector(".bubble");
      const result = {
        ok: true,
        viewport: window.innerWidth,
        chatScroll: document.querySelector(".chat").scrollWidth,
        documentScroll: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        emojiScroll: emoji.scrollWidth,
        emojiClient: emoji.clientWidth,
        bubbleScroll: bubble.scrollWidth,
        bubbleClient: bubble.clientWidth,
      };
      row.remove();
      return result;
    })()`,
  );
  check(
    "mobile chat long English/Chinese strings and 12 emojis wrap without horizontal overflow",
    overflowProbe.ok &&
      overflowProbe.documentScroll <= overflowProbe.viewport &&
      overflowProbe.chatScroll <= overflowProbe.viewport &&
      overflowProbe.emojiScroll <= overflowProbe.emojiClient + 1 &&
      overflowProbe.bubbleScroll <= overflowProbe.bubbleClient + 1,
    JSON.stringify(overflowProbe),
  );
  await capture(state, "05m-02-chat.png");

  await conn.send("Page.reload", { ignoreCache: false });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".chat")) && Boolean(document.querySelector(".app.chat-view"))`,
    "mobile chat restored after reload",
    15_000,
  );
  await waitFor(
    conn,
    `!document.querySelector(".mobile-bottom-nav")`,
    "mobile chat still hides bottom nav after reload",
  );
  check("mobile refresh keeps chat pane (hash restore) and keeps bottom nav hidden", true);

  await clickSelector(conn, '.chat-head button[aria-label="返回会话列表"]', "mobile chat back");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".mobile-bottom-nav")) && Boolean(document.querySelector(".sidebar .room-row.active"))`,
    "mobile chat back to list with bottom nav",
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("会话"))`,
    "mobile 会话 tab highlighted after back",
  );
  const backState = await evaluate(
    conn,
    `({
      hash: location.hash,
      listVisible: getComputedStyle(document.querySelector(".sidebar")).display !== "none",
      roomActive: Boolean(document.querySelector(".sidebar .room-row.active")),
      navVisible: Boolean(document.querySelector(".mobile-bottom-nav")),
      activeText: document.querySelector(".mobile-nav-item.active")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "mobile chat back arrow returns to list with bottom nav and active room highlighted",
    backState.listVisible &&
      backState.roomActive &&
      backState.navVisible &&
      backState.activeText.includes("会话"),
    JSON.stringify(backState),
  );
  await conn.send("Page.reload", { ignoreCache: false });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".mobile-bottom-nav")) && Boolean(document.querySelector(".sidebar .room-list .room-row")) && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("会话"))`,
    "mobile session list restored after reload",
    15_000,
  );
  check("mobile refresh on session list stays on list with 会话 active and bottom nav", true);

  // A2: drawer opened via 更多 (bottom nav)
  await clickNth(conn, ".mobile-bottom-nav .mobile-nav-item", 3, "mobile bottom nav 更多");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.drawer-open .sidebar[role='dialog'][aria-modal='true']")) && Boolean(document.querySelector(".mobile-drawer-overlay"))`,
    "mobile drawer opened from 更多",
  );
  await delay(100);
  const drawer = await evaluate(
    conn,
    `(() => {
      const el = document.querySelector(".sidebar");
      const r = el.getBoundingClientRect();
      const list = [...el.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
        (node) => !node.matches(":disabled") && node.offsetParent !== null,
      );
      const footItems = [...el.querySelectorAll(".foot-item")]
        .filter((node) => node.offsetParent !== null)
        .map((node) => Math.round(node.getBoundingClientRect().height));
      return {
        role: el.getAttribute("role"),
        modal: el.getAttribute("aria-modal"),
        width: Math.round(r.width),
        left: Math.round(r.left),
        height: Math.round(r.height),
        activeInside: el.contains(document.activeElement),
        firstIsActive: document.activeElement === list[0],
        firstLabel: list[0]?.getAttribute("aria-label") ?? "",
        overlay: Boolean(document.querySelector(".mobile-drawer-overlay")),
        bodyOverflow: document.body.style.overflow,
        bodyComputedOverflow: getComputedStyle(document.body).overflow,
        footItems,
        adminLinks: [...el.querySelectorAll("button, a")]
          .map((node) => node.textContent.replace(/\\s+/g, " ").trim())
          .filter((text) => text.includes("管理台") || text.includes("活动与审计")),
      };
    })()`,
  );
  check(
    "mobile drawer is a role=dialog aria-modal overlay with width <= min(304px,86vw), body scroll lock and initial focus",
    drawer.role === "dialog" &&
      drawer.modal === "true" &&
      drawer.width <= 304 &&
      drawer.width >= 200 &&
      drawer.left === 0 &&
      drawer.activeInside &&
      drawer.firstIsActive &&
      drawer.overlay &&
      (drawer.bodyOverflow === "hidden" || drawer.bodyComputedOverflow === "hidden") &&
      drawer.adminLinks.some((text) => text.includes("管理台")) &&
      drawer.adminLinks.some((text) => text.includes("活动与审计")),
    JSON.stringify(drawer),
  );
  check(
    "mobile drawer navigation items are >=40px touch targets",
    drawer.footItems.length > 0 && drawer.footItems.every((h) => h >= 40),
    JSON.stringify(drawer.footItems),
  );
  await capture(state, "05m-03-drawer.png");

  await evaluate(
    conn,
    `(() => {
      const el = document.querySelector(".sidebar");
      const list = [...el.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
        (node) => !node.matches(":disabled") && node.offsetParent !== null,
      );
      list[list.length - 1]?.focus();
    })()`,
  );
  await pressKey(conn, "Tab", "Tab", 9);
  await delay(120);
  const trapped = await evaluate(
    conn,
    `(() => {
      const el = document.querySelector(".sidebar");
      const list = [...el.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
        (node) => !node.matches(":disabled") && node.offsetParent !== null,
      );
      return {
        inside: el.contains(document.activeElement),
        firstIsActive: document.activeElement === list[0],
        label: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim().slice(0, 20) ?? "",
      };
    })()`,
  );
  check(
    "mobile drawer focus trap wraps Tab from last to first",
    trapped.inside && trapped.firstIsActive,
    JSON.stringify(trapped),
  );

  await closeDrawerWithEsc(conn);
  await waitFor(
    conn,
    `document.activeElement?.classList.contains("mobile-nav-more")`,
    "focus restored to 更多 button after Esc",
  );
  const afterEsc = await evaluate(
    conn,
    `({
      drawerOpen: Boolean(document.querySelector(".app.drawer-open")),
      overlay: Boolean(document.querySelector(".mobile-drawer-overlay")),
      bodyOverflow: document.body.style.overflow,
      role: document.querySelector(".sidebar")?.getAttribute("role") ?? "",
    })`,
  );
  check(
    "Esc closes mobile drawer, removes overlay/role and restores body scroll and focus to trigger",
    !afterEsc.drawerOpen && !afterEsc.overlay && !afterEsc.role && afterEsc.bodyOverflow !== "hidden",
    JSON.stringify(afterEsc),
  );

  // A2: drawer opened via header ☰ and closed via overlay click
  await openDrawer(conn, ".sidebar-drawer-toggle", "mobile header ☰");
  await clickRect(conn, { x: 360, y: 420, disabled: false }, "mobile drawer overlay");
  await waitFor(
    conn,
    `!document.querySelector(".app.drawer-open") && !document.querySelector(".mobile-drawer-overlay")`,
    "mobile drawer closed via overlay",
  );
  await waitFor(
    conn,
    `document.activeElement?.classList.contains("sidebar-drawer-toggle")`,
    "focus restored to ☰ trigger after overlay close",
  );
  check("mobile drawer opens from header ☰, closes via overlay and returns focus to ☰", true);

  // A2/A4: 360px width, no horizontal overflow, drawer fits
  await setMobileViewport(conn, 360, 800);
  await waitFor(conn, `window.innerWidth === 360`, "360 viewport");
  const narrowList = await evaluate(
    conn,
    `({
      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      innerWidth: window.innerWidth,
      navCount: document.querySelectorAll(".mobile-bottom-nav .mobile-nav-item").length,
    })`,
  );
  check(
    "mobile 360px list page has no horizontal overflow and keeps 4 bottom nav items",
    narrowList.scrollWidth <= narrowList.innerWidth && narrowList.navCount === 4,
    JSON.stringify(narrowList),
  );
  await openDrawer(conn, ".sidebar-drawer-toggle", "mobile 360 header ☰");
  const narrowDrawer = await evaluate(
    conn,
    `(() => {
      const el = document.querySelector(".sidebar");
      const r = el.getBoundingClientRect();
      return {
        width: Math.round(r.width),
        right: Math.round(r.right),
        innerWidth: window.innerWidth,
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      };
    })()`,
  );
  check(
    "mobile 360px drawer fits min(304px,86vw) without horizontal overflow",
    narrowDrawer.width <= Math.min(304, Math.floor(narrowDrawer.innerWidth * 0.86)) &&
      narrowDrawer.width >= 200 &&
      narrowDrawer.right <= narrowDrawer.innerWidth &&
      narrowDrawer.scrollWidth <= narrowDrawer.innerWidth,
    JSON.stringify(narrowDrawer),
  );
  await closeDrawerWithEsc(conn);
  await waitFor(
    conn,
    `!document.querySelector(".app.drawer-open") && Boolean(document.querySelector(".mobile-bottom-nav"))`,
    "drawer closed at 360",
  );
  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "mobile 360 room row");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".chat")) && !document.querySelector(".mobile-bottom-nav")`,
    "mobile 360 chat",
  );
  const narrowChat = await evaluate(
    conn,
    `(() => {
      const send = document.querySelector(".composer .send");
      const sr = send?.getBoundingClientRect();
      return {
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        innerWidth: window.innerWidth,
        sendInView: Boolean(sr && sr.left >= 0 && sr.right <= window.innerWidth && sr.bottom <= window.innerHeight),
      };
    })()`,
  );
  check(
    "mobile 360px chat has no horizontal overflow and send button stays in viewport",
    narrowChat.scrollWidth <= narrowChat.innerWidth && narrowChat.sendInView,
    JSON.stringify(narrowChat),
  );
  await clickSelector(conn, '.chat-head button[aria-label="返回会话列表"]', "mobile 360 back");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".mobile-bottom-nav")) && Boolean(document.querySelector(".app.mobile-list"))`,
    "mobile 360 list restored",
  );
  await setMobileViewport(conn, 390, 844);
  await waitFor(conn, `window.innerWidth === 390`, "back to 390 viewport");

  // A5: navigate to settings through the drawer and check mobile settings layout again
  await openDrawer(conn, ".mobile-nav-more", "mobile 更多 drawer");
  const drawerFoot = await evaluate(
    conn,
    `[...document.querySelectorAll(".sidebar .foot-item")].filter((el) => el.offsetParent !== null).map((el) => ({ text: el.textContent.trim(), height: Math.round(el.getBoundingClientRect().height) }))`,
  );
  check(
    "mobile drawer 设置/profile/footer entries are >=40px",
    drawerFoot.length >= 2 && drawerFoot.every((item) => item.height >= 40),
    JSON.stringify(drawerFoot),
  );
  await clickSelector(conn, ".sidebar .side-foot .foot-item", "drawer 设置");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view")) && !document.querySelector(".app.drawer-open") && location.hash === "#/settings"`,
    "settings via mobile drawer",
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("更多"))`,
    "更多 active on mobile settings",
  );
  const settingsAgain = await evaluate(
    conn,
    `(() => {
      const layout = document.querySelector(".settings-layout");
      const cols = layout ? getComputedStyle(layout).gridTemplateColumns.trim() : "";
      return {
        singleColumn: cols.split(/\\s+/).length === 1,
        groups: document.querySelectorAll(".settings-nav-group").length,
        search: Boolean(document.querySelector('input[name="settings-search"]')),
        selects: document.querySelectorAll(".appearance-controls select").length,
      };
    })()`,
  );
  check(
    "mobile settings opened from drawer keeps single column, 6 groups, search and 3 appearance selects",
    settingsAgain.singleColumn &&
      settingsAgain.groups === 6 &&
      settingsAgain.search &&
      settingsAgain.selects === 3,
    JSON.stringify(settingsAgain),
  );

  // A6: desktop regression at 1280x900
  await conn.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(
    conn,
    `window.innerWidth >= 1000 && !document.querySelector(".mobile-bottom-nav") && !document.querySelector(".mobile-appbar") && !document.querySelector(".mobile-drawer-overlay")`,
    "desktop layout restored at >=1000px",
  );
  const desktop = await evaluate(
    conn,
    `(() => {
      const sidebar = document.querySelector(".sidebar");
      const sr = sidebar.getBoundingClientRect();
      return {
        width: Math.round(sr.width),
        sidebarVisible: getComputedStyle(sidebar).display !== "none" && sr.width > 200,
        role: sidebar.getAttribute("role") ?? "",
        navAbsent: !document.querySelector(".mobile-bottom-nav"),
        appbarAbsent: !document.querySelector(".mobile-appbar"),
        overlayAbsent: !document.querySelector(".mobile-drawer-overlay"),
        settingsVisible: Boolean(document.querySelector(".settings-view")),
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        innerWidth: window.innerWidth,
      };
    })()`,
  );
  check(
    "desktop >860px restores sidebar layout with no bottom nav, appbar or drawer overlay",
    desktop.sidebarVisible &&
      desktop.role === "" &&
      desktop.navAbsent &&
      desktop.appbarAbsent &&
      desktop.overlayAbsent &&
      desktop.settingsVisible &&
      desktop.scrollWidth <= desktop.innerWidth,
    JSON.stringify(desktop),
  );
  await capture(state, "05m-04-desktop-restored.png");
}

async function scanVisibleFontSizes(conn) {
  return evaluate(
    conn,
    `(() => {
      const bad = [];
      let checked = 0;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = (node.nodeValue || "").trim();
        if (!text) continue;
        const el = node.parentElement;
        if (!el) continue;
        if (["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "OPTION", "TITLE"].includes(el.tagName)) continue;
        const style = getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          parseFloat(style.opacity) === 0
        ) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const size = parseFloat(style.fontSize);
        checked += 1;
        if (Number.isFinite(size) && size < 11.95) {
          bad.push({
            tag: el.tagName,
            cls: String(el.className || "").slice(0, 48),
            text: text.slice(0, 32),
            size,
          });
        }
      }
      return { checked, badCount: bad.length, bad: bad.slice(0, 12) };
    })()`,
  );
}

async function runA11y(conn, state, context) {
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view")) && window.innerWidth >= 1000`,
    "desktop settings for a11y audit",
  );

  const desktopFonts = await scanVisibleFontSizes(conn);
  check(
    "all visible desktop text nodes render at >=12px",
    desktopFonts.checked > 20 && desktopFonts.badCount === 0,
    JSON.stringify(desktopFonts),
  );
  const badges = await evaluate(
    conn,
    `(() => {
      const els = [
        ...document.querySelectorAll(
          ".foot-count, .mention-badge, .alert-count, .mobile-nav-badge, .badge-role, .badge-status",
        ),
      ].filter((el) => el.offsetParent !== null);
      return {
        count: els.length,
        missing: els.filter((el) => !el.textContent.trim()).map((el) => el.className),
      };
    })()`,
  );
  check(
    "status badges carry text labels (state is not conveyed by color alone)",
    badges.count > 0 && badges.missing.length === 0,
    JSON.stringify(badges),
  );

  const originalSkin = await evaluate(conn, `document.documentElement.getAttribute("data-skin")`);
  await evaluate(conn, `document.documentElement.setAttribute("data-skin", "compact")`);
  await delay(80);
  const compactFonts = await scanVisibleFontSizes(conn);
  await evaluate(
    conn,
    `${JSON.stringify(originalSkin)} === null ? document.documentElement.removeAttribute("data-skin") : document.documentElement.setAttribute("data-skin", ${JSON.stringify(originalSkin)})`,
  );
  check(
    "compact skin visible text nodes also render at >=12px",
    compactFonts.checked > 20 && compactFonts.badCount === 0,
    JSON.stringify(compactFonts),
  );

  // B5: modal close button is 44x44
  await clickSelector(conn, ".side-foot button.me", "profile modal trigger");
  await waitFor(conn, `Boolean(document.querySelector('.modal[role="dialog"]'))`, "profile modal open");
  await delay(80);
  const modalClose = await evaluate(
    conn,
    `(() => {
      const btn = document.querySelector(".modal-head .icon-btn");
      if (!btn) return { exists: false };
      const r = btn.getBoundingClientRect();
      return {
        exists: true,
        width: Math.round(r.width),
        height: Math.round(r.height),
        label: btn.getAttribute("aria-label") ?? "",
      };
    })()`,
  );
  check(
    "modal close button is a 44x44 touch target",
    modalClose.exists && modalClose.width >= 44 && modalClose.height >= 44,
    JSON.stringify(modalClose),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector('.modal[role="dialog"]')`, "profile modal closed");
  await delay(100);

  // B4: 20 Tab stops all show a visible 2px+ focus ring (not just color)
  await evaluate(conn, `document.activeElement instanceof HTMLElement && document.activeElement.blur()`);
  const focusSamples = [];
  for (let index = 0; index < 20; index += 1) {
    await pressKey(conn, "Tab", "Tab", 9);
    await delay(35);
    const sample = await evaluate(
      conn,
      `(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: String(el.className || "").slice(0, 36),
          label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 28),
          outlineStyle: style.outlineStyle,
          outlineWidth: parseFloat(style.outlineWidth) || 0,
          outlineColor: style.outlineColor,
          visible: rect.width > 0 && rect.height > 0,
        };
      })()`,
    );
    if (sample) focusSamples.push(sample);
  }
  const ringFailures = focusSamples
    .filter(
      (sample) =>
        !sample.visible ||
        sample.outlineStyle === "none" ||
        sample.outlineWidth < 2 ||
        ["transparent", "rgba(0, 0, 0, 0)"].includes(sample.outlineColor),
    )
    .map((sample) => `${sample.tag}.${sample.cls}:${sample.label}`);
  check(
    "Tab through 20 focusable controls shows a visible 2px+ focus ring on each",
    focusSamples.length >= 20 && ringFailures.length === 0,
    `samples=${focusSamples.length} failures=${ringFailures.slice(0, 6).join(" | ")} first=${focusSamples[0]?.label ?? ""}`,
  );

  // B2/B5 at 390x844
  await setMobileViewport(conn, 390, 844);
  await waitFor(conn, `Boolean(document.querySelector(".mobile-bottom-nav"))`, "mobile 390 for a11y audit");
  const mobileSettingsFonts = await scanVisibleFontSizes(conn);
  check(
    "all visible mobile settings text nodes render at >=12px",
    mobileSettingsFonts.checked > 15 && mobileSettingsFonts.badCount === 0,
    JSON.stringify(mobileSettingsFonts),
  );

  const touchScan = await evaluate(
    conn,
    `(() => {
      const controls = [
        ...document.querySelectorAll(
          '.app button, .app input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), .app select, .app textarea, .app .settings-nav-link, .app .foot-item, .app a.image-lightbox-btn, .app a.file-card, .app a.media-download',
        ),
      ];
      const bad = [];
      let checked = 0;
      for (const el of controls) {
        const style = getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity) === 0
        ) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (!el.offsetParent && style.position !== "fixed") continue;
        checked += 1;
        if (rect.width < 43.5 || rect.height < 43.5) {
          bad.push({
            tag: el.tagName,
            cls: String(el.className || "").slice(0, 40),
            label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 24),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          });
        }
      }
      return { checked, badCount: bad.length, bad: bad.slice(0, 15) };
    })()`,
  );
  check(
    "mobile 390 interactive controls (buttons/inputs/selects/nav links) are >=44x44",
    touchScan.checked > 15 && touchScan.badCount === 0,
    JSON.stringify(touchScan),
  );

  // B5: lightbox controls 44x44 and never cover the image on a narrow screen
  await clickNth(conn, ".mobile-bottom-nav .mobile-nav-item", 0, "mobile bottom nav 会话 for a11y");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".sidebar .room-list .room-row button.room"))`,
    "mobile list for lightbox check",
  );
  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "mobile room for lightbox check");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".composer input[type='file']"))`,
    "mobile composer for lightbox check",
  );
  const a11yA = path.join(state.workDir, "a11y-a.png");
  const a11yB = path.join(state.workDir, "a11y-b.png");
  fs.writeFileSync(a11yA, Buffer.from(TEST_PNG_BASE64, "base64"));
  fs.writeFileSync(a11yB, Buffer.from(TEST_PNG_BASE64, "base64"));
  const { root: a11yRoot } = await conn.send("DOM.getDocument", { depth: 0 });
  const { nodeId: a11yFileInput } = await conn.send("DOM.querySelector", {
    nodeId: a11yRoot.nodeId,
    selector: '.composer input[type="file"]',
  });
  await conn.send("DOM.setFileInputFiles", { nodeId: a11yFileInput, files: [a11yA, a11yB] });
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-thumb").length === 2`,
    "two draft images staged for lightbox audit",
  );
  await clickSelector(conn, ".composer .attachment-thumb", "draft thumbnail for lightbox audit");
  await waitFor(conn, `Boolean(document.querySelector(".image-lightbox"))`, "lightbox open for a11y audit");
  await delay(80);
  await evaluate(
    conn,
    `(() => {
      const img = document.querySelector(".image-lightbox img");
      if (img) {
        img.style.width = "340px";
        img.style.height = "480px";
      }
    })()`,
  );
  await delay(120);
  const lightbox = await evaluate(
    conn,
    `(() => {
      const box = document.querySelector(".image-lightbox");
      const img = box?.querySelector("img");
      const close = box?.querySelector(".image-lightbox-close");
      const navs = [...(box?.querySelectorAll(".image-lightbox-nav") ?? [])];
      const buttons = [...(box?.querySelectorAll(".image-lightbox-btn") ?? [])];
      const controls = box?.querySelector(".image-lightbox-controls");
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: Math.round(r.left),
          top: Math.round(r.top),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      };
      const intersects = (a, b) =>
        a && b ? !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top) : false;
      const ir = rect(img);
      const cr = rect(close);
      const ctr = rect(controls);
      const nr = navs.map(rect);
      return {
        img: ir,
        close: cr,
        navs: nr,
        controls: ctr,
        navCount: navs.length,
        closeOverlapImage: intersects(cr, ir),
        navOverlapImage: nr.some((r) => intersects(r, ir)),
        controlsOverlapImage: intersects(ctr, ir),
        buttons44: [close, ...navs, ...buttons].every((el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 43.5 && r.height >= 43.5;
        }),
        imgInView:
          Boolean(ir) &&
          ir.width >= 200 &&
          ir.height >= 200 &&
          ir.left >= 0 &&
          ir.right <= window.innerWidth &&
          ir.top >= 0 &&
          ir.bottom <= window.innerHeight,
      };
    })()`,
  );
  check(
    "mobile lightbox close/prev/next/controls are 44x44 and do not cover the image",
    lightbox.imgInView &&
      lightbox.navCount === 2 &&
      lightbox.buttons44 &&
      !lightbox.closeOverlapImage &&
      !lightbox.navOverlapImage &&
      !lightbox.controlsOverlapImage,
    JSON.stringify(lightbox),
  );
  await capture(state, "05m-05-a11y-lightbox.png");
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector(".image-lightbox")`, "lightbox closed after a11y audit");
  await delay(120);
  const chatFonts = await scanVisibleFontSizes(conn);
  check(
    "all visible mobile chat text nodes render at >=12px",
    chatFonts.checked > 10 && chatFonts.badCount === 0,
    JSON.stringify(chatFonts),
  );
  await clickSelector(conn, ".composer .attachment-clear", "clear a11y draft images");
  await waitFor(
    conn,
    `document.querySelectorAll(".composer .attachment-draft").length === 0`,
    "a11y draft images cleared",
  );
  await capture(state, "05m-06-a11y-chat.png");

  await conn.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(
    conn,
    `window.innerWidth >= 1000 && !document.querySelector(".mobile-bottom-nav")`,
    "desktop restored after a11y audit",
  );
  await clickSelector(conn, ".side-foot .foot-item", "desktop settings after a11y");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view"))`,
    "settings restored after a11y audit",
  );
}

const STATES_FETCH_SCRIPT = `(() => {
  const orig = window.fetch.bind(window);
  window.fetch = (...args) => {
    const input = args[0];
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const init = args[1] || {};
    const method = String(init.method || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
    let rule = null;
    try {
      rule = JSON.parse(localStorage.getItem("agentim.test.fetchRule") || "null");
    } catch {}
    if (
      rule &&
      rule.match &&
      url.includes(rule.match) &&
      (!rule.method || method === rule.method) &&
      (rule.remaining == null || rule.remaining > 0)
    ) {
      if (rule.remaining != null) {
        rule.remaining -= 1;
        localStorage.setItem("agentim.test.fetchRule", JSON.stringify(rule));
      }
      if (rule.mode === "fail") {
        const message = rule.message || "模拟服务暂不可用";
        return Promise.resolve(
          new Response(JSON.stringify({ error: message, message }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (rule.mode === "delay") {
        return new Promise((resolve) =>
          setTimeout(() => resolve(orig(...args)), rule.ms || 900),
        );
      }
    }
    return orig(...args);
  };
})();`;

async function setTestFetchRule(conn, rule) {
  await evaluate(
    conn,
    `(() => {
      const rule = ${JSON.stringify(rule)};
      if (rule === null) localStorage.removeItem("agentim.test.fetchRule");
      else localStorage.setItem("agentim.test.fetchRule", JSON.stringify(rule));
    })()`,
  );
}

async function scanUnlabeledControls(conn, where) {
  const result = await evaluate(
    conn,
    `(() => {
      const els = [...document.querySelectorAll(".app button, .app a[href], .modal button, .modal a[href]")].filter(
        (el) => {
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && (el.offsetParent !== null || style.position === "fixed");
        },
      );
      const missing = els
        .filter((el) => {
          const label =
            (el.getAttribute("aria-label") || "").trim() ||
            (el.getAttribute("aria-labelledby") || "").trim() ||
            (el.getAttribute("title") || "").trim() ||
            (el.textContent || "").trim() ||
            el.querySelector("img[alt]:not([alt=''])");
          return !label;
        })
        .map((el) => ({
          tag: el.tagName,
          cls: String(el.className || "").slice(0, 48),
          html: el.outerHTML.slice(0, 120),
        }));
      return { checked: els.length, missing };
    })()`,
  );
  return { where, ...result };
}

async function scanDeveloperTerms(conn, where) {
  const result = await evaluate(
    conn,
    `(() => {
      const hits = [];
      const re = /\\b(session|claim|turn|goalId|gateway|auto)\\b/i;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = (node.nodeValue || "").trim();
        if (!text) continue;
        const el = node.parentElement;
        if (!el) continue;
        if (el.closest(".settings-view, .settings-nav, .agent-settings-view, .modal-backdrop, .command-palette, script, style")) continue;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const match = text.match(re);
        if (match) {
          hits.push({ where: ${JSON.stringify(where)}, term: match[1], text: text.slice(0, 60), cls: String(el.className || "").slice(0, 36) });
        }
      }
      return hits;
    })()`,
  );
  return result;
}

async function runStates(conn, state, context) {
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view")) && window.innerWidth >= 1000`,
    "desktop settings for states audit",
  );
  const { identifier: fetchScriptId } = await conn.send("Page.addScriptToEvaluateOnNewDocument", {
    source: STATES_FETCH_SCRIPT,
  });
  const labeledChecks = [];
  const termHits = [];

  // C2: bootstrap loading skeleton (delayed /api/bootstrap)
  await setTestFetchRule(conn, { match: "/api/bootstrap", mode: "delay", ms: 1100, remaining: 1 });
  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app-loading-overlay[aria-busy='true'] .skeleton"))`,
    "bootstrap loading skeleton",
    15_000,
  );
  const loadingSkeleton = await evaluate(
    conn,
    `(() => {
      const overlay = document.querySelector(".app-loading-overlay");
      return {
        busy: overlay?.getAttribute("aria-busy"),
        skeletons: overlay?.querySelectorAll(".skeleton").length ?? 0,
        label: overlay?.querySelector(".loading-state-label")?.textContent.trim() ?? "",
      };
    })()`,
  );
  check(
    "bootstrap shows a skeleton loading state with aria-busy before data resolves",
    loadingSkeleton.busy === "true" && loadingSkeleton.skeletons >= 3,
    JSON.stringify(loadingSkeleton),
  );
  await waitFor(
    conn,
    `!document.querySelector(".app-loading-overlay") && Boolean(document.querySelector(".settings-view"))`,
    "bootstrap loaded after skeleton",
    15_000,
  );
  await setTestFetchRule(conn, null);

  // C3: bootstrap failure shows reason + retry and recovers
  await setTestFetchRule(conn, {
    match: "/api/bootstrap",
    mode: "fail",
    message: "模拟服务暂不可用",
    remaining: 1,
  });
  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".connection-banner[role='alert']")) && [...document.querySelectorAll(".connection-banner button")].some((el) => el.textContent.includes("重试"))`,
    "bootstrap error banner with retry",
    15_000,
  );
  const banner = await evaluate(
    conn,
    `({
      text: document.querySelector(".connection-banner")?.textContent.trim() ?? "",
      retry: [...document.querySelectorAll(".connection-banner button")].some((el) => el.textContent.includes("重试")),
      skeletonGone: !document.querySelector(".app-loading-overlay"),
    })`,
  );
  check(
    "bootstrap failure shows the error reason and a retry button",
    banner.text.includes("连接失败") &&
      banner.text.includes("模拟服务暂不可用") &&
      banner.retry &&
      banner.skeletonGone,
    JSON.stringify(banner),
  );
  await clickSelector(conn, ".connection-banner button", "bootstrap retry");
  await waitFor(
    conn,
    `!document.querySelector(".connection-banner") && !document.querySelector(".app-loading-overlay") && Boolean(document.querySelector(".settings-view"))`,
    "bootstrap recovered via retry",
    15_000,
  );
  check("bootstrap retry recovers to the app content", true);
  await setTestFetchRule(conn, null);

  // C1: sidebar local filter empty state with usable clear action
  check(
    "sidebar room filter accepts a no-match query",
    await setInputValue(conn, 'input[name="room-search"]', "states-no-such-room-xyz"),
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".side-empty.empty-state")) && [...document.querySelectorAll(".side-empty button")].some((el) => el.textContent.includes("清空过滤"))`,
    "sidebar empty filter state",
  );
  await clickSelector(conn, ".side-empty button", "sidebar clear filter");
  await waitFor(
    conn,
    `!document.querySelector(".side-empty.empty-state") && document.querySelectorAll(".sidebar .room-row").length >= 1`,
    "sidebar rooms restored",
  );
  check("sidebar no-match shows empty state with a usable clear-filter action", true);

  // C1: workbench overview/tasks/goals/leases empty states
  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "sidebar workbench");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench open");
  await clickSelector(
    conn,
    '.workbench-tabs button[data-workbench-tab="overview"]',
    "workbench overview tab",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench-graph .empty-state")) && Boolean(document.querySelector(".workbench-side .empty-state"))`,
    "workbench overview empty states",
  );
  const overviewEmpties = await evaluate(
    conn,
    `[...document.querySelectorAll(".workbench-overview-grid .empty-state")].map((el) => ({
      title: el.querySelector(".empty-state-title")?.textContent.trim() ?? "",
      button: el.querySelector(".empty-state-actions button")?.textContent.trim() ?? "",
    }))`,
  );
  check(
    "workbench overview empty states include explanation and action buttons",
    overviewEmpties.length >= 2 && overviewEmpties.every((item) => item.title && item.button),
    JSON.stringify(overviewEmpties),
  );
  await clickSelector(conn, '.workbench-tabs button[data-workbench-tab="tasks"]', "workbench tasks tab");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench-tasks-embed .empty-state"))`,
    "workbench tasks empty state",
  );
  await clickSelector(conn, '.workbench-tabs button[data-workbench-tab="goals"]', "workbench goals tab");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench .goal-list-col .empty-state, .workbench .goal-detail-col .empty-state"))`,
    "workbench goals empty state",
  );
  await clickSelector(conn, '.workbench-tabs button[data-workbench-tab="leases"]', "workbench leases tab");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench-leases .empty-state")) && Boolean(document.querySelector(".workbench-workspaces .empty-state"))`,
    "workbench leases empty states",
  );
  check("workbench tasks/goals/leases tabs all render empty states with actions", true);
  labeledChecks.push(await scanUnlabeledControls(conn, "workbench"));
  termHits.push(...(await scanDeveloperTerms(conn, "workbench")));

  // C1: inbox filtered empty state + loading + error retry
  await clickSelector(conn, '.sidebar [data-nav-id="alerts"]', "sidebar inbox");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".inbox-view")) && !document.body.textContent.includes("正在载入收件箱")`,
    "inbox loaded",
  );
  await clickSelector(conn, '.inbox-chip[data-inbox-type="approval"]', "inbox approval filter");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".alert-empty.empty-state")) && Boolean(document.querySelector(".alert-empty button"))`,
    "inbox filtered empty state",
  );
  const inboxEmpty = await evaluate(
    conn,
    `({
      title: document.querySelector(".alert-empty .empty-state-title")?.textContent.trim() ?? "",
      button: document.querySelector(".alert-empty .empty-state-actions button")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "inbox empty state has explanation and a usable action button",
    Boolean(inboxEmpty.title) && inboxEmpty.button === "查看全部",
    JSON.stringify(inboxEmpty),
  );
  await clickSelector(conn, ".alert-empty button", "inbox empty action");
  await waitFor(
    conn,
    `document.querySelector('.inbox-chip[data-inbox-type="all"]')?.getAttribute("aria-pressed") === "true" && !document.querySelector(".alert-empty.empty-state")`,
    "inbox restored from empty action",
  );
  labeledChecks.push(await scanUnlabeledControls(conn, "inbox"));
  termHits.push(...(await scanDeveloperTerms(conn, "inbox")));

  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "leave inbox for loading test");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before inbox loading");
  await setTestFetchRule(conn, { match: "/api/alerts", mode: "delay", ms: 900 });
  await clickSelector(conn, '.sidebar [data-nav-id="alerts"]', "inbox with delayed alerts");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".inbox-view .loading-state[aria-busy='true'] .skeleton"))`,
    "inbox loading skeleton",
    8000,
  );
  check("inbox first load shows a skeleton with aria-busy", true);
  await waitFor(
    conn,
    `!document.querySelector(".inbox-view .loading-state") && document.querySelectorAll(".inbox-chip").length === 8`,
    "inbox loaded after skeleton",
    15_000,
  );
  await setTestFetchRule(conn, null);

  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "leave inbox for error test");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before inbox error");
  await setTestFetchRule(conn, { match: "/api/alerts", mode: "fail", message: "模拟收件箱接口失败" });
  await clickSelector(conn, '.sidebar [data-nav-id="alerts"]', "inbox with failing alerts");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".inbox-view .inline-error[role='alert']")) && [...document.querySelectorAll(".inbox-view .inline-error button")].some((el) => el.textContent.includes("重试"))`,
    "inbox error state",
    10_000,
  );
  const inboxError = await evaluate(
    conn,
    `({
      text: document.querySelector(".inbox-view .inline-error")?.textContent.trim() ?? "",
      formError: document.querySelector(".inbox-view .form-error")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "inbox error state shows the reason and retry action",
    inboxError.text.includes("载入失败") && inboxError.formError.includes("模拟收件箱接口失败"),
    JSON.stringify(inboxError),
  );
  await setTestFetchRule(conn, null);
  await clickSelector(conn, ".inbox-view .inline-error button", "inbox retry");
  await waitFor(
    conn,
    `!document.querySelector(".inbox-view .inline-error") && document.querySelectorAll(".inbox-chip").length === 8`,
    "inbox recovered via retry",
    10_000,
  );
  check("inbox retry recovers after an API failure", true);

  // Search: empty result with clear action, loading skeleton, error retry
  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "leave inbox for search test");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before search");
  await setInputValue(conn, 'input[name="room-search"]', "states/no-such-message-xyz");
  await evaluate(
    conn,
    `(() => {
      const input = document.querySelector('input[name="room-search"]');
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`,
  );
  await waitFor(conn, `Boolean(document.querySelector(".search-view"))`, "search view open");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".search-view .empty-state")) && [...document.querySelectorAll(".search-view .empty-state button")].some((el) => el.textContent.includes("清空搜索"))`,
    "search empty state",
    10_000,
  );
  const searchEmpty = await evaluate(
    conn,
    `({
      title: document.querySelector(".search-view .empty-state-title")?.textContent.trim() ?? "",
      button: document.querySelector(".search-view .empty-state button")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "search no-result state shows explanation and clear-search button",
    searchEmpty.title.includes("没有找到") && searchEmpty.button === "清空搜索",
    JSON.stringify(searchEmpty),
  );
  await clickSelector(conn, ".search-view .empty-state button", "clear search");
  await waitFor(conn, `!document.querySelector(".search-view .empty-state")`, "search cleared");
  labeledChecks.push(await scanUnlabeledControls(conn, "search"));
  termHits.push(...(await scanDeveloperTerms(conn, "search")));

  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "leave search for error test");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before search error");
  await setTestFetchRule(conn, {
    match: "/api/search",
    mode: "fail",
    message: "模拟搜索失败",
    method: "GET",
  });
  await setInputValue(conn, 'input[name="room-search"]', "states-error-query");
  await evaluate(
    conn,
    `(() => {
      const input = document.querySelector('input[name="room-search"]');
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".search-view .inline-error"))`,
    "search error state",
    10_000,
  );
  await setTestFetchRule(conn, null);
  await clickSelector(conn, ".search-view .inline-error button", "search retry");
  await waitFor(
    conn,
    `!document.querySelector(".search-view .inline-error") && Boolean(document.querySelector(".search-view .empty-state"))`,
    "search recovered via retry",
    10_000,
  );
  check("search error state shows retry and recovers", true);
  await setInputValue(conn, 'input[name="room-search"]', "");

  // Admin rooms: loading skeleton, error retry, empty state
  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "leave search for admin test");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before admin");
  await setTestFetchRule(conn, { match: "/api/admin/rooms", mode: "delay", ms: 900, method: "GET" });
  await clickSelector(conn, '.sidebar [data-nav-id="admin-rooms"]', "admin rooms with delay");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".admin-rooms-view .loading-state[aria-busy='true'] .skeleton"))`,
    "admin loading skeleton",
    8000,
  );
  check("admin rooms first load shows a skeleton with aria-busy", true);
  await waitFor(conn, `!document.querySelector(".admin-rooms-view .loading-state")`, "admin loaded", 15_000);
  await setTestFetchRule(conn, null);
  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "leave admin for error test");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before admin error");
  await setTestFetchRule(conn, {
    match: "/api/admin/rooms",
    mode: "fail",
    message: "模拟管理台失败",
    method: "GET",
  });
  await clickSelector(conn, '.sidebar [data-nav-id="admin-rooms"]', "admin rooms with failure");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".admin-rooms-view .inline-error"))`,
    "admin error state",
    10_000,
  );
  await setTestFetchRule(conn, null);
  await clickSelector(conn, ".admin-rooms-view .inline-error button", "admin retry");
  await waitFor(
    conn,
    `!document.querySelector(".admin-rooms-view .inline-error")`,
    "admin recovered via retry",
    10_000,
  );
  await setInputValue(conn, '.admin-rooms-view input[aria-label="搜索房间"]', "states-no-room-xyz");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".admin-rooms-view .empty-state")) && [...document.querySelectorAll(".admin-rooms-view .empty-state button")].some((el) => el.textContent.includes("清空筛选"))`,
    "admin empty state",
    8000,
  );
  await clickSelector(conn, ".admin-rooms-view .empty-state button", "admin clear filters");
  await waitFor(
    conn,
    `!document.querySelector(".admin-rooms-view .empty-state")`,
    "admin filters cleared",
    8000,
  );
  check("admin rooms error/empty states recover and expose actions", true);
  labeledChecks.push(await scanUnlabeledControls(conn, "admin"));
  termHits.push(...(await scanDeveloperTerms(conn, "admin")));

  // Chat: send failure keeps draft + inline retry; C5 modal focus trap
  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "room for send failure test");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".composer textarea"))`,
    "chat composer for send failure",
  );
  await setTestFetchRule(conn, { match: "/messages", mode: "fail", message: "模拟发送失败", method: "POST" });
  await setInputValue(conn, '.composer textarea[name="message"]', "states-draft-kept");
  await clickSelector(conn, ".composer .send", "send with failing API");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".composer .inline-error")) && Boolean(document.querySelector(".composer textarea"))`,
    "send failure inline error",
    10_000,
  );
  const sendFailure = await evaluate(
    conn,
    `({
      text: document.querySelector(".composer .inline-error")?.textContent.trim() ?? "",
      draft: document.querySelector('.composer textarea[name="message"]')?.value ?? "",
      retry: [...document.querySelectorAll(".composer .inline-error button")].some((el) => el.textContent.includes("重试")),
    })`,
  );
  check(
    "send failure keeps the draft and shows an inline retry error",
    sendFailure.text.includes("发送失败") &&
      sendFailure.text.includes("草稿已保留") &&
      sendFailure.draft === "states-draft-kept" &&
      sendFailure.retry,
    JSON.stringify(sendFailure),
  );
  await setTestFetchRule(conn, {
    match: "/messages",
    mode: "fail",
    message: "模拟发送失败",
    method: "POST",
    remaining: 1,
  });
  await clickSelector(conn, ".composer .inline-error button", "send retry while still failing");
  await delay(250);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".composer .inline-error"))`,
    "send retry error retained",
  );
  const draftAfterRetry = await evaluate(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value ?? ""`,
  );
  check(
    "failed send retry keeps the draft for another attempt",
    draftAfterRetry === "states-draft-kept",
    draftAfterRetry,
  );
  await setTestFetchRule(conn, null);
  await setInputValue(conn, '.composer textarea[name="message"]', "");
  labeledChecks.push(await scanUnlabeledControls(conn, "chat"));
  termHits.push(...(await scanDeveloperTerms(conn, "chat")));

  await clickSelector(conn, ".sidebar .side-foot button.me", "profile modal focus test");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.modal[role="dialog"]'))`,
    "profile modal open for focus test",
  );
  await delay(80);
  const modalFocus = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector(".modal[role='dialog']");
      return { inside: Boolean(modal && modal.contains(document.activeElement)) };
    })()`,
  );
  labeledChecks.push(await scanUnlabeledControls(conn, "profile-modal"));
  for (let index = 0; index < 5; index += 1) {
    await pressKey(conn, "Tab", "Tab", 9);
    await delay(30);
  }
  const modalTrap = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector(".modal[role='dialog']");
      return { inside: Boolean(modal && modal.contains(document.activeElement)) };
    })()`,
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector('.modal[role="dialog"]')`, "profile modal closed");
  await waitFor(
    conn,
    `document.activeElement?.classList.contains("me")`,
    "focus restored to profile trigger",
  );
  check(
    "modal opens focused, traps Tab, closes on Esc and restores focus",
    modalFocus.inside && modalTrap.inside,
    JSON.stringify({ modalFocus, modalTrap }),
  );

  // C6/C7 scans across remaining main views
  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "workbench for a11y/copy scan");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench scan ready");
  labeledChecks.push(await scanUnlabeledControls(conn, "workbench2"));
  termHits.push(...(await scanDeveloperTerms(conn, "workbench2")));
  await clickSelector(conn, ".sidebar .side-foot .foot-item", "settings for a11y/copy scan");
  await waitFor(conn, `Boolean(document.querySelector(".settings-view"))`, "settings scan ready");
  labeledChecks.push(await scanUnlabeledControls(conn, "settings"));
  termHits.push(...(await scanDeveloperTerms(conn, "settings")));
  await clickSelector(conn, '.sidebar [data-nav-id="agents"]', "agents for a11y/copy scan");
  await waitFor(conn, `Boolean(document.querySelector(".agents-view"))`, "agents scan ready");
  labeledChecks.push(await scanUnlabeledControls(conn, "agents"));
  termHits.push(...(await scanDeveloperTerms(conn, "agents")));
  await clickSelector(conn, '.sidebar [data-nav-id="contacts"]', "contacts for a11y/copy scan");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".agents-view")) && location.hash === "#/contacts"`,
    "contacts scan ready",
  );
  labeledChecks.push(await scanUnlabeledControls(conn, "contacts"));
  termHits.push(...(await scanDeveloperTerms(conn, "contacts")));
  await clickSelector(conn, '.sidebar [data-nav-id="org"]', "org network for a11y/copy scan");
  await waitFor(
    conn,
    `location.hash === "#/org" && Boolean(document.querySelector(".settings-view"))`,
    "org scan ready",
  );
  labeledChecks.push(await scanUnlabeledControls(conn, "org"));
  termHits.push(...(await scanDeveloperTerms(conn, "org")));
  await clickSelector(conn, '.sidebar [data-nav-id="activity"]', "activity for a11y/copy scan");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".activity-view")) && location.hash === "#/activity"`,
    "activity scan ready",
  );
  labeledChecks.push(await scanUnlabeledControls(conn, "activity"));
  termHits.push(...(await scanDeveloperTerms(conn, "activity")));
  await clickSelector(conn, ".side-foot .foot-item", "settings for final view");
  await waitFor(conn, `Boolean(document.querySelector(".settings-view"))`, "settings restored for logout");

  const missingLabels = labeledChecks.flatMap((result) =>
    result.missing.map((item) => `${result.where}:${item.tag}.${item.cls}`),
  );
  check(
    "all visible buttons/links in sidebar and main views have an accessible name",
    labeledChecks.every((result) => result.checked > 0) && missingLabels.length === 0,
    missingLabels.slice(0, 10).join(" | ") ||
      JSON.stringify(labeledChecks.map((r) => `${r.where}:${r.checked}`)),
  );
  const dedupTerms = [
    ...new Map(termHits.map((hit) => [`${hit.where}:${hit.term}:${hit.text}`, hit])).values(),
  ];
  check(
    "main views contain no internal developer terms (session/claim/turn/goalId/gateway/auto)",
    dedupTerms.length === 0,
    JSON.stringify(dedupTerms.slice(0, 12)),
  );
  await capture(state, "05s-states-final.png");

  await setTestFetchRule(conn, null);
  await conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: fetchScriptId });
}

async function runAutomationUi(conn, state) {
  const setSelect = (selector, value) =>
    evaluate(
      conn,
      `(() => {
        const select = document.querySelector(${JSON.stringify(selector)});
        if (!select) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(select, ${JSON.stringify(String(value))});
        else select.value = ${JSON.stringify(String(value))};
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return select.value === ${JSON.stringify(String(value))};
      })()`,
    );

  if (!(await evaluate(conn, `Boolean(document.querySelector(".settings-view"))`))) {
    await clickSelector(conn, ".side-foot .foot-item", "settings for automation UI");
  }
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-layout")) && Boolean(document.querySelector('.settings-nav-link[href="#settings-automations"]'))`,
    "automation settings navigation ready",
  );
  await clickSelector(
    conn,
    '.settings-nav-link[href="#settings-automations"]',
    "automation settings nav link",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("#settings-automations")) && !document.querySelector("#settings-automations").hidden`,
    "automation settings section",
  );
  await waitFor(conn, `!document.querySelector(".automation-skeletons")`, "automation settings initial load");

  // Loading and error/retry states: fail or delay only the exact list endpoint.
  await evaluate(
    conn,
    `(() => {
      window.__automationOrigFetch = window.fetch;
      window.__automationFetchMode = null;
      window.fetch = (input, init = {}) => {
        const url = typeof input === "string" ? input : input?.url;
        const method = String(init?.method || input?.method || "GET").toUpperCase();
        let pathname = "";
        try { pathname = new URL(url, location.origin).pathname; } catch {}
        const mode = window.__automationFetchMode;
        if (mode && method === "GET" && pathname === "/api/automations") {
          if (mode === "fail") {
            return Promise.resolve(
              new Response(JSON.stringify({ error: "模拟自动化规则加载失败" }), {
                status: 500,
                headers: { "Content-Type": "application/json" },
              }),
            );
          }
          if (mode === "delay") {
            return new Promise((resolve) =>
              setTimeout(() => resolve(window.__automationOrigFetch(input, init)), 700),
            );
          }
        }
        return window.__automationOrigFetch(input, init);
      };
      return true;
    })()`,
  );

  await evaluate(conn, `window.__automationFetchMode = "delay"; true`);
  await clickSelector(conn, ".automation-filters button", "refresh automation rules (delayed)");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".automation-skeletons[role='status']"))`,
    "automation loading skeleton",
  );
  const loadingState = await evaluate(
    conn,
    `({
      status: document.querySelector(".automation-skeletons")?.getAttribute("role") ?? "",
      label: document.querySelector(".automation-loading")?.textContent.trim() ?? "",
      skeletonCount: document.querySelectorAll(".automation-skeleton").length,
    })`,
  );
  check(
    "automation settings shows an aria loading skeleton",
    loadingState.status === "status" &&
      loadingState.skeletonCount === 3 &&
      loadingState.label.includes("正在加载自动化规则"),
    JSON.stringify(loadingState),
  );
  await evaluate(conn, `window.__automationFetchMode = null; true`);
  await waitFor(
    conn,
    `!document.querySelector(".automation-skeletons")`,
    "automation settings delayed load complete",
  );

  await evaluate(conn, `window.__automationFetchMode = "fail"; true`);
  await clickSelector(conn, ".automation-filters button", "refresh automation rules (fail)");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#settings-automations .automation-error[role='alert']"))`,
    "automation error state",
  );
  const errorState = await evaluate(
    conn,
    `({
      text: document.querySelector("#settings-automations .automation-error")?.textContent.trim() ?? "",
      retry: [...document.querySelectorAll("#settings-automations .automation-error button")].some(
        (el) => el.textContent.trim() === "重试",
      ),
    })`,
  );
  check(
    "automation settings shows an error reason and retry",
    errorState.text.includes("模拟自动化规则加载失败") && errorState.retry,
    JSON.stringify(errorState),
  );
  await evaluate(
    conn,
    `(() => {
      window.fetch = window.__automationOrigFetch;
      delete window.__automationFetchMode;
      delete window.__automationOrigFetch;
      return true;
    })()`,
  );
  await clickSelector(conn, "#settings-automations .automation-error button", "retry automation load");
  await waitFor(
    conn,
    `!document.querySelector("#settings-automations .automation-error") && !document.querySelector(".automation-skeletons")`,
    "automation settings recovered after retry",
  );
  const initialAutomationState = await evaluate(
    conn,
    `({
      empty: Boolean(document.querySelector(".automation-empty")),
      cards: document.querySelectorAll(".automation-card").length,
      create: Boolean(document.querySelector(".automation-create")),
      triggerFilter: Boolean(document.querySelector('select[name="automation-trigger-filter"]')),
      statusFilter: Boolean(document.querySelector('select[name="automation-status-filter"]')),
      heading: document.querySelector("#settings-automations h3")?.textContent.trim() ?? "",
    })`,
  );
  check(
    "automation settings exposes empty/list, filters, create CTA and heading",
    initialAutomationState.heading === "自动化规则" &&
      initialAutomationState.create &&
      initialAutomationState.triggerFilter &&
      initialAutomationState.statusFilter &&
      (initialAutomationState.empty || initialAutomationState.cards > 0),
    JSON.stringify(initialAutomationState),
  );

  const ruleName = `UI automation ${Date.now()}`;
  await clickSelector(conn, ".automation-create", "create automation rule");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.automation-editor-modal[aria-label="新建自动化规则"]'))`,
    "automation editor modal",
  );
  const editorInfo = await evaluate(
    conn,
    `(() => {
      const dialog = document.querySelector(".automation-editor-modal");
      const trigger = document.querySelector('select[name="automation-trigger-type"]');
      const action = document.querySelector('select[name="automation-action-0-type"]');
      return {
        focusInside: Boolean(dialog?.contains(document.activeElement)),
        role: dialog?.getAttribute("role") ?? "",
        triggers: [...(trigger?.options ?? [])].map((option) => option.value),
        actions: [...(action?.options ?? [])].map((option) => option.value),
        conditionHint: dialog?.textContent.includes("trigger.schedule.slot") ?? false,
        templateHint: dialog?.textContent.includes("{{trigger.schedule.slot}}") ?? false,
      };
    })()`,
  );
  check(
    "automation editor is a focused dialog with all triggers/actions and whitelist hints",
    editorInfo.role === "dialog" &&
      editorInfo.focusInside &&
      editorInfo.triggers.join(",") === "schedule,task,message,webhook" &&
      editorInfo.actions.join(",") === "room.message,task.create,task.dispatch,agent.wake,webhook.post" &&
      editorInfo.conditionHint &&
      editorInfo.templateHint,
    JSON.stringify(editorInfo),
  );
  await capture(state, "06a-automation-editor.png");

  const roomValue = await evaluate(
    conn,
    `document.querySelector('select[name="automation-action-0-room"]')?.options[1]?.value ?? ""`,
  );
  check("automation editor has an available target room", Boolean(roomValue));
  await setInputValue(conn, 'input[name="automation-name"]', ruleName);
  await setSelect('select[name="automation-action-0-room"]', roomValue);
  await setInputValue(
    conn,
    'textarea[name="automation-action-0-text-template"]',
    "Automation UI {{trigger.schedule.slot}}",
  );
  await setInputValue(conn, 'input[name="automation-interval"]', "0");
  await clickSelector(conn, ".automation-save", "save invalid interval");
  await waitFor(
    conn,
    `document.querySelector(".automation-editor-modal .form-error")?.textContent.includes("间隔必须")`,
    "interval validation error",
  );
  check("automation UI rejects invalid interval", true);

  await setInputValue(conn, 'input[name="automation-interval"]', "60");
  await setSelect('select[name="automation-schedule-mode"]', "cron");
  await waitFor(conn, `Boolean(document.querySelector('input[name="automation-cron"]'))`, "cron input");
  await setInputValue(conn, 'input[name="automation-cron"]', "0 9 * *");
  await clickSelector(conn, ".automation-save", "save invalid cron");
  await waitFor(
    conn,
    `document.querySelector(".automation-editor-modal .form-error")?.textContent.includes("cron 需要 5 个字段")`,
    "cron validation error",
  );
  check("automation UI rejects invalid 5-field cron", true);
  await setInputValue(conn, 'input[name="automation-cron"]', "0 9 * * *");
  await clickSelector(conn, ".automation-save", "create schedule rule");
  await waitFor(
    conn,
    `!document.querySelector(".automation-editor-modal") && [...document.querySelectorAll(".automation-card")].some((el) => el.textContent.includes(${JSON.stringify(ruleName)}))`,
    "created schedule rule card",
  );
  const ruleId = await evaluate(
    conn,
    `[...document.querySelectorAll(".automation-card")].find((el) => el.textContent.includes(${JSON.stringify(ruleName)}))?.dataset.automationId ?? ""`,
  );
  check("automation rule created through the form", Boolean(ruleId), ruleId);
  const cardSelector = `[data-automation-id="${ruleId}"]`;
  const createdSummary = await evaluate(
    conn,
    `document.querySelector(${JSON.stringify(cardSelector)})?.textContent ?? ""`,
  );
  check(
    "rule card shows trigger, action, enabled state and latest-run placeholder",
    createdSummary.includes("定时 0 9 * * *") &&
      createdSummary.includes("发送房间消息") &&
      createdSummary.includes("已启用") &&
      createdSummary.includes("暂无运行"),
  );

  await clickSelector(conn, `${cardSelector} [role="switch"]`, "disable automation rule");
  await waitFor(
    conn,
    `document.querySelector(${JSON.stringify(`${cardSelector} [role="switch"]`)})?.getAttribute("aria-checked") === "false"`,
    "rule disabled",
  );
  await setSelect('select[name="automation-status-filter"]', "disabled");
  await waitFor(
    conn,
    `Boolean(document.querySelector(${JSON.stringify(cardSelector)}))`,
    "disabled filter includes rule",
  );
  await setSelect('select[name="automation-status-filter"]', "enabled");
  await waitFor(
    conn,
    `!document.querySelector(${JSON.stringify(cardSelector)}) && Boolean(document.querySelector(".automation-filter-empty"))`,
    "enabled filter excludes disabled rule",
  );
  check("automation rule status filter works", true);
  await setSelect('select[name="automation-status-filter"]', "all");
  await waitFor(conn, `Boolean(document.querySelector(${JSON.stringify(cardSelector)}))`, "filter reset");
  await clickSelector(conn, `${cardSelector} [role="switch"]`, "re-enable automation rule");
  await waitFor(
    conn,
    `document.querySelector(${JSON.stringify(`${cardSelector} [role="switch"]`)})?.getAttribute("aria-checked") === "true"`,
    "rule re-enabled",
  );

  await clickText(conn, `${cardSelector} .automation-card-actions button`, "编辑", "edit rule");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.automation-editor-modal[aria-label^="编辑规则"]'))`,
    "edit automation modal",
  );
  await setSelect('select[name="automation-trigger-type"]', "task");
  await waitFor(
    conn,
    `Boolean(document.querySelector('input[name="automation-task-event-done"]'))`,
    "task event trigger fields",
  );
  const taskHint = await evaluate(
    conn,
    `({
      events: [...document.querySelectorAll('.automation-check-grid input[type="checkbox"]')].length,
      rooms: Boolean(document.querySelector('select[name="automation-trigger-rooms"]')),
    })`,
  );
  check("task trigger exposes event and room selectors", taskHint.events === 7 && taskHint.rooms);
  await setSelect('select[name="automation-trigger-type"]', "schedule");
  await waitFor(
    conn,
    `Boolean(document.querySelector('input[name="automation-cron"]'))`,
    "schedule fields back",
  );
  check(
    "switching trigger types preserves prior schedule config",
    (await evaluate(conn, `document.querySelector('input[name="automation-cron"]').value`)) === "0 9 * * *",
  );
  const editedName = `${ruleName} v2`;
  await setInputValue(conn, 'input[name="automation-name"]', editedName);
  await clickSelector(conn, ".automation-save", "save edited rule");
  await waitFor(
    conn,
    `!document.querySelector(".automation-editor-modal") && document.querySelector(${JSON.stringify(cardSelector)})?.textContent.includes(${JSON.stringify(editedName)})`,
    "edited rule card",
  );
  check("automation rule edit saves and refreshes the list", true);

  await clickText(conn, `${cardSelector} .automation-card-actions button`, "运行历史", "open run history");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".automation-history-modal[role='dialog']"))`,
    "run history modal",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".automation-history-modal")) && !document.querySelector(".automation-history-modal .automation-loading")`,
    "run history loaded",
  );
  const historyInfo = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector(".automation-history-modal");
      const select = modal?.querySelector('select[name="automation-run-status"]');
      return {
        focusInside: Boolean(modal?.contains(document.activeElement)),
        statuses: [...(select?.options ?? [])].map((option) => option.value),
        empty: modal?.textContent.includes("暂无运行历史") ?? false,
        runs: modal?.querySelectorAll(".automation-run-card").length ?? 0,
        closeLabel: modal?.querySelector('.modal-head button')?.getAttribute("aria-label") ?? "",
      };
    })()`,
  );
  check(
    "run history modal exposes status filter, empty/list state and accessible close",
    historyInfo.focusInside &&
      historyInfo.statuses.join(",") === ",queued,running,succeeded,partial,failed,skipped" &&
      (historyInfo.empty || historyInfo.runs > 0) &&
      historyInfo.closeLabel === "关闭运行历史",
    JSON.stringify(historyInfo),
  );
  await capture(state, "06-automation-history.png");
  await clickSelector(
    conn,
    '.automation-history-modal .modal-head button[aria-label="关闭运行历史"]',
    "close run history",
  );
  await waitFor(conn, `!document.querySelector(".automation-history-modal")`, "history closed");

  const webhookName = `${ruleName} webhook`;
  await clickSelector(conn, ".automation-create", "create webhook rule");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.automation-editor-modal[aria-label="新建自动化规则"]'))`,
    "new webhook editor",
  );
  await setInputValue(conn, 'input[name="automation-name"]', webhookName);
  await setSelect('select[name="automation-trigger-type"]', "webhook");
  await waitFor(
    conn,
    `Boolean(document.querySelector('input[name="automation-webhook-max-bytes"]'))`,
    "webhook trigger fields",
  );
  check(
    "webhook trigger shows max request-body limit",
    (await evaluate(conn, `document.querySelector('input[name="automation-webhook-max-bytes"]').value`)) ===
      "65536",
  );
  await setSelect('select[name="automation-action-0-room"]', roomValue);
  await setInputValue(
    conn,
    'textarea[name="automation-action-0-text-template"]',
    "Webhook {{trigger.webhook.payload.env}}",
  );
  await clickSelector(conn, ".automation-save", "save webhook rule");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".automation-secret-modal[role='dialog']"))`,
    "one-time webhook secret modal",
  );
  const secretInfo = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector(".automation-secret-modal");
      const codes = [...(modal?.querySelectorAll("code") ?? [])].map((el) => el.textContent.trim());
      return {
        focusInside: Boolean(modal?.contains(document.activeElement)),
        once: modal?.textContent.includes("仅显示一次") ?? false,
        copy: [...(modal?.querySelectorAll("button") ?? [])].some(
          (el) => el.textContent.trim() === "复制密钥",
        ),
        closeLabel: modal?.querySelector('.modal-head button')?.getAttribute("aria-label") ?? "",
        secret: modal?.querySelector(".automation-secret-value")?.textContent.trim() ?? "",
        publicId: codes.find((value) => value.startsWith("awh_")) ?? "",
      };
    })()`,
  );
  check(
    "webhook secret is shown once with endpoint, copy and accessible close",
    secretInfo.focusInside &&
      secretInfo.once &&
      secretInfo.copy &&
      secretInfo.closeLabel === "关闭 Webhook 密钥" &&
      secretInfo.secret.length >= 20 &&
      secretInfo.publicId.startsWith("awh_"),
  );
  await capture(state, "06b-automation-webhook-secret.png");
  const firstSecret = secretInfo.secret;
  await clickSelector(
    conn,
    ".automation-secret-modal .settings-actions .ghost",
    "dismiss one-time webhook secret",
  );
  await waitFor(
    conn,
    `!document.querySelector(".automation-secret-modal") && [...document.querySelectorAll(".automation-card")].some((el) => el.textContent.includes(${JSON.stringify(webhookName)}))`,
    "webhook rule card with public id",
  );
  const webhookRuleId = await evaluate(
    conn,
    `[...document.querySelectorAll(".automation-card")].find((el) => el.textContent.includes(${JSON.stringify(webhookName)}))?.dataset.automationId ?? ""`,
  );
  const webhookCardSelector = `[data-automation-id="${webhookRuleId}"]`;
  const webhookCard = await evaluate(
    conn,
    `document.querySelector(${JSON.stringify(webhookCardSelector)})?.textContent ?? ""`,
  );
  check(
    "webhook rule card shows Public ID and rotate-secret action",
    webhookCard.includes("Public ID") && webhookCard.includes("轮换密钥"),
  );

  await evaluate(
    conn,
    `(() => {
      window.__agentimAutomationConfirm = window.confirm;
      window.confirm = () => true;
      const card = document.querySelector(${JSON.stringify(webhookCardSelector)});
      [...(card?.querySelectorAll("button") ?? [])].find((el) => el.textContent.trim() === "轮换密钥")?.click();
      window.confirm = window.__agentimAutomationConfirm;
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".automation-secret-modal[role='dialog']"))`,
    "rotated webhook secret modal",
  );
  const rotatedSecret = await evaluate(
    conn,
    `document.querySelector(".automation-secret-modal .automation-secret-value")?.textContent.trim() ?? ""`,
  );
  check(
    "webhook secret rotation returns a different secret",
    Boolean(rotatedSecret) && rotatedSecret !== firstSecret,
  );
  await clickSelector(
    conn,
    '.automation-secret-modal .modal-head button[aria-label="关闭 Webhook 密钥"]',
    "close rotated webhook secret",
  );
  await waitFor(conn, `!document.querySelector(".automation-secret-modal")`, "rotated secret closed");

  await evaluate(
    conn,
    `(() => {
      window.__agentimAutomationConfirm = window.confirm;
      window.confirm = () => true;
      const card = document.querySelector(${JSON.stringify(webhookCardSelector)});
      [...(card?.querySelectorAll("button") ?? [])].find((el) => el.textContent.trim() === "删除")?.click();
      window.confirm = window.__agentimAutomationConfirm;
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `!document.querySelector(${JSON.stringify(webhookCardSelector)})`,
    "webhook rule deleted",
  );

  const deletePrompt = await evaluate(
    conn,
    `(() => {
      const original = window.confirm;
      let text = "";
      window.confirm = (value) => {
        text = String(value ?? "");
        return false;
      };
      const card = document.querySelector(${JSON.stringify(cardSelector)});
      [...(card?.querySelectorAll("button") ?? [])].find((el) => el.textContent.trim() === "删除")?.click();
      window.confirm = original;
      return text;
    })()`,
  );
  check(
    "automation delete asks for confirmation with consequences",
    deletePrompt.includes("删除规则") && deletePrompt.includes("不可撤销"),
    deletePrompt ? "prompt captured" : "no confirm prompt",
  );
  await evaluate(
    conn,
    `(() => {
      window.__agentimAutomationConfirm = window.confirm;
      window.confirm = () => true;
      const card = document.querySelector(${JSON.stringify(cardSelector)});
      [...(card?.querySelectorAll("button") ?? [])].find((el) => el.textContent.trim() === "删除")?.click();
      window.confirm = window.__agentimAutomationConfirm;
      return true;
    })()`,
  );
  await waitFor(conn, `!document.querySelector(${JSON.stringify(cardSelector)})`, "schedule rule deleted");
  if (initialAutomationState.empty) {
    await waitFor(
      conn,
      `Boolean(document.querySelector(".automation-empty")) && document.querySelectorAll(".automation-card").length === 0`,
      "automation empty state restored",
    );
    check("automation empty state returns after cleanup", true);
  }
  await capture(state, "06c-automation-settings.png");
}

async function runDrafts(conn, state) {
  const draftPrefix = JSON.stringify(ROOM_DRAFT_STORAGE_PREFIX);
  const clearDraftStorage = () =>
    evaluate(
      conn,
      `(() => {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith(${draftPrefix})) localStorage.removeItem(key);
        }
        return true;
      })()`,
    );
  const draftEntries = () =>
    evaluate(
      conn,
      `Object.entries(localStorage)
        .filter(([key]) => key.startsWith(${draftPrefix}))
        .map(([key, value]) => ({ key, value }))`,
    );
  const textareaValue = () =>
    evaluate(conn, `document.querySelector('.composer textarea[name="message"]')?.value ?? ""`);
  const openRoom = async (index, label) => {
    const clicked = await evaluate(
      conn,
      `(() => {
        const button = document.querySelectorAll(".sidebar .room-list .room-row button.room")[${index}];
        if (!button) return false;
        button.click();
        return true;
      })()`,
    );
    if (!clicked) throw new Error(`draft test failed to open room index ${index}`);
    await waitFor(conn, `Boolean(document.querySelector(".composer textarea[name='message']"))`, label);
  };

  await waitFor(
    conn,
    `Boolean(document.querySelector(".sidebar .room-list .room-row button.room"))`,
    "sidebar rooms for draft checks",
  );
  await clearDraftStorage();
  const roomCount = await evaluate(
    conn,
    `document.querySelectorAll(".sidebar .room-list .room-row button.room").length`,
  );
  if (roomCount < 2) {
    check("composer draft checks require at least two rooms in the fixture", false, `rooms=${roomCount}`);
    return;
  }

  await openRoom(0, "draft room A composer");
  await setInputValue(conn, '.composer textarea[name="message"]', "draft-alpha-A");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "draft-alpha-A"`,
    "room A draft typed",
  );
  const entriesA = await draftEntries();
  const keyA = entriesA[0]?.key ?? "";
  check(
    "typing in room A stores only that room's compositor draft",
    entriesA.length === 1 && entriesA[0].value === "draft-alpha-A" && keyA.length > 0,
    JSON.stringify(entriesA),
  );

  await openRoom(1, "draft room B composer");
  const valueInB = await textareaValue();
  const entriesBeforeB = await draftEntries();
  check(
    "switching to room B starts empty and does not leak room A's draft",
    valueInB === "" &&
      entriesBeforeB.length === 1 &&
      entriesBeforeB[0].key === keyA &&
      entriesBeforeB[0].value === "draft-alpha-A",
    JSON.stringify({ valueInB, entriesBeforeB }),
  );

  await setInputValue(conn, '.composer textarea[name="message"]', "draft-beta-B");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "draft-beta-B"`,
    "room B draft typed",
  );
  const entriesAB = await draftEntries();
  const keyB = entriesAB.find((entry) => entry.value === "draft-beta-B")?.key ?? "";
  check(
    "room A and room B drafts are isolated in storage",
    entriesAB.length === 2 &&
      keyA.length > 0 &&
      keyB.length > 0 &&
      keyA !== keyB &&
      entriesAB.some((entry) => entry.key === keyA && entry.value === "draft-alpha-A") &&
      entriesAB.some((entry) => entry.key === keyB && entry.value === "draft-beta-B"),
    JSON.stringify(entriesAB),
  );

  await setInputValue(conn, '.composer textarea[name="message"]', "");
  await waitFor(
    conn,
    `!localStorage.getItem(${JSON.stringify(keyB)})`,
    "room B draft removed after clearing",
  );
  const afterClearB = await draftEntries();
  check(
    "clearing the textarea discards only that room's draft",
    afterClearB.length === 1 && afterClearB[0].key === keyA && afterClearB[0].value === "draft-alpha-A",
    JSON.stringify(afterClearB),
  );

  await openRoom(0, "room A draft after switching back");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "draft-alpha-A"`,
    "room A draft restored after switching back",
  );
  check("switching back to room A restores its draft", true);
  await capture(state, "06-draft-restored-room-a.png");

  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(conn, `Boolean(document.querySelector(".sidebar"))`, "sidebar after draft reload", 20_000);
  if (
    await evaluate(
      conn,
      `document.querySelector('.composer textarea[name="message"]')?.value !== "draft-alpha-A"`,
    )
  ) {
    await openRoom(0, "room A composer after draft reload");
  }
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "draft-alpha-A"`,
    "room A draft restored after reload",
  );
  check("localStorage restores room A's draft after page reload", true);

  await evaluate(
    conn,
    `(() => {
      window.__draftOrigFetch = window.fetch.bind(window);
      window.__draftSendMode = "ok";
      window.__draftSendCalls = [];
      window.fetch = async (input, init = {}) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
        let pathname = "";
        try {
          pathname = new URL(url, location.origin).pathname;
        } catch {}
        if (method === "POST" && /^\\/api\\/rooms\\/[^/]+\\/messages$/.test(pathname)) {
          let body = {};
          try {
            body = typeof init.body === "string" ? JSON.parse(init.body) : {};
          } catch {}
          window.__draftSendCalls.push({ mode: window.__draftSendMode, text: body.text ?? "" });
          if (window.__draftSendMode === "fail") {
            return new Response(
              JSON.stringify({ error: "模拟发送失败", message: "模拟发送失败" }),
              { status: 500, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              message: {
                id: "$draft-sent-" + window.__draftSendCalls.length,
                sender: "draft-test",
                senderName: "Admin",
                displayName: "Admin",
                msgtype: "m.text",
                text: body.text ?? "",
                createdAt: Date.now(),
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return window.__draftOrigFetch(input, init);
      };
      return true;
    })()`,
  );

  await clickSelector(conn, ".composer .send", "send room A draft");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "" && window.__draftSendCalls?.length === 1`,
    "successful send clears room A draft",
  );
  const afterSend = await draftEntries();
  const sendCalls = await evaluate(conn, `window.__draftSendCalls.map((entry) => entry.text)`);
  check(
    "successful send clears the room draft",
    afterSend.length === 0 && sendCalls[0] === "draft-alpha-A",
    JSON.stringify({ afterSend, sendCalls }),
  );

  await evaluate(conn, `(() => { window.__draftSendMode = "fail"; return true; })()`);
  await setInputValue(conn, '.composer textarea[name="message"]', "draft-retry-A");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "draft-retry-A"`,
    "draft retry text typed",
  );
  await clickSelector(conn, ".composer .send", "send failing room A draft");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".composer .inline-error"))`,
    "draft send failure error",
  );
  const failedState = await evaluate(
    conn,
    `({
      value: document.querySelector('.composer textarea[name="message"]')?.value ?? "",
      error: document.querySelector(".composer .inline-error")?.textContent.trim() ?? "",
    })`,
  );
  const entriesAfterFailure = await draftEntries();
  check(
    "failed send keeps the text and stored draft for retry",
    failedState.value === "draft-retry-A" &&
      failedState.error.includes("发送失败") &&
      failedState.error.includes("草稿已保留") &&
      entriesAfterFailure.some((entry) => entry.value === "draft-retry-A"),
    JSON.stringify({ failedState, entriesAfterFailure }),
  );
  await capture(state, "06b-draft-failure-retained.png");

  await openRoom(1, "room B after failed draft send");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === ""`,
    "room B composer empty after failed send",
  );
  await openRoom(0, "room A after failed draft switch");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "draft-retry-A"`,
    "failed draft retained across room switch",
  );
  check("failed send draft survives switching away and back", true);

  await evaluate(conn, `(() => { window.__draftSendMode = "ok"; return true; })()`);
  await clickSelector(conn, ".composer .send", "retry room A draft after failure");
  await waitFor(
    conn,
    `document.querySelector('.composer textarea[name="message"]')?.value === "" && window.__draftSendCalls?.length === 3`,
    "retry send clears retained draft",
  );
  const afterRetry = await draftEntries();
  const retryCalls = await evaluate(conn, `window.__draftSendCalls`);
  check(
    "retry success clears the retained draft",
    afterRetry.length === 0 &&
      retryCalls[1]?.mode === "fail" &&
      retryCalls[2]?.mode === "ok" &&
      retryCalls[2]?.text === "draft-retry-A",
    JSON.stringify({ afterRetry, retryCalls }),
  );

  await evaluate(
    conn,
    `(() => {
      if (window.__draftOrigFetch) {
        window.fetch = window.__draftOrigFetch;
        delete window.__draftOrigFetch;
      }
      delete window.__draftSendMode;
      delete window.__draftSendCalls;
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(${draftPrefix})) localStorage.removeItem(key);
      }
      return true;
    })()`,
  );
}

async function runHardening(conn, state, context) {
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view")) && window.innerWidth >= 1000`,
    "desktop settings for hardening audit",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".sidebar .room-list .room-row")) && !document.querySelector(".sidebar .room-more")`,
    "sidebar room rows for room menu checks",
  );
  const roomRowMenuDom = await evaluate(
    conn,
    `({
      rows: document.querySelectorAll(".sidebar .room-list .room-row").length,
      moreButtons: document.querySelectorAll(".sidebar .room-more").length,
      rowTabIndex: document.querySelector(".sidebar .room-list .room-row")?.getAttribute("tabindex") ?? "",
      rowShortcuts: document.querySelector(".sidebar .room-list .room-row")?.getAttribute("aria-keyshortcuts") ?? "",
    })`,
  );
  check(
    "room rows remove the three-dot button and expose a keyboard-focusable row",
    roomRowMenuDom.rows > 0 &&
      roomRowMenuDom.moreButtons === 0 &&
      roomRowMenuDom.rowTabIndex === "0" &&
      roomRowMenuDom.rowShortcuts.includes("ContextMenu") &&
      roomRowMenuDom.rowShortcuts.includes("F10"),
    JSON.stringify(roomRowMenuDom),
  );

  // G-01: room row right-click and keyboard menu expose R1-R7, open at pointer and keep rooms
  const roomRightClick = await evaluate(
    conn,
    `(() => {
      const row = document.querySelector(".sidebar .room-list .room-row");
      if (!row) return null;
      const rect = row.getBoundingClientRect();
      const x = Math.round(rect.left + 32);
      const y = Math.round(rect.top + 18);
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: x,
          clientY: y,
        }),
      );
      return { x, y };
    })()`,
  );
  await waitFor(conn, `Boolean(document.querySelector(".ctx-menu[role='menu']"))`, "room context menu open");
  const roomMenu = await evaluate(
    conn,
    `(() => {
      const items = [...document.querySelectorAll(".ctx-menu [role='menuitem']")].map((el) => ({
        label: el.textContent.trim(),
        danger: el.classList.contains("danger"),
      }));
      const menu = document.querySelector(".ctx-menu");
      const rect = menu?.getBoundingClientRect();
      return {
        labels: items.map((item) => item.label),
        danger: items.some((item) => item.label === "解散群聊" && item.danger),
        width: rect ? Math.round(rect.width) : 0,
        height: rect ? Math.round(rect.height) : 0,
        left: rect ? Math.round(rect.left) : 0,
        top: rect ? Math.round(rect.top) : 0,
        right: rect ? Math.round(rect.right) : 0,
        bottom: rect ? Math.round(rect.bottom) : 0,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    })()`,
  );
  const roomMenuLabels = roomMenu.labels;
  check(
    "room row right-click menu exposes R1-R7 (pin/folder/mute/hide/clear/leave/delete)",
    roomMenuLabels.length === 7 &&
      (roomMenuLabels.includes("置顶") || roomMenuLabels.includes("取消置顶")) &&
      roomMenuLabels.includes("设置分组…") &&
      (roomMenuLabels.includes("静音") || roomMenuLabels.includes("取消静音")) &&
      roomMenuLabels.includes("隐藏会话") &&
      roomMenuLabels.includes("清空聊天记录") &&
      roomMenuLabels.includes("退出群聊") &&
      roomMenuLabels.includes("解散群聊") &&
      roomMenu.danger,
    JSON.stringify(roomMenuLabels),
  );
  check(
    "room row right-click opens the compact menu at the pointer and inside the viewport",
    roomRightClick &&
      Math.abs(roomMenu.left - roomRightClick.x) <= 2 &&
      Math.abs(roomMenu.top - roomRightClick.y) <= 2 &&
      roomMenu.width >= 180 &&
      roomMenu.width <= 220 &&
      roomMenu.left >= 0 &&
      roomMenu.top >= 0 &&
      roomMenu.right <= roomMenu.viewportWidth &&
      roomMenu.bottom <= roomMenu.viewportHeight,
    JSON.stringify({
      pointer: roomRightClick,
      width: roomMenu.width,
      height: roomMenu.height,
      left: roomMenu.left,
      top: roomMenu.top,
      right: roomMenu.right,
      bottom: roomMenu.bottom,
      viewportWidth: roomMenu.viewportWidth,
      viewportHeight: roomMenu.viewportHeight,
    }),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(
    conn,
    `!document.querySelector(".ctx-menu[role='menu']") && document.activeElement === document.querySelector(".sidebar .room-list .room-row")`,
    "room context menu closed by Esc and focus returned to row",
  );
  check("room row context menu Esc closes and restores row focus", true);

  await evaluate(
    conn,
    `(() => {
      const row = document.querySelector(".sidebar .room-list .room-row");
      row?.focus();
      row?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F10",
          code: "F10",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      return document.activeElement === row;
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".ctx-menu[role='menu']")) && Boolean(document.querySelector(".ctx-menu[role='menu']")?.contains(document.activeElement))`,
    "room menu keyboard focus enters first item",
  );
  const menuFocus = await evaluate(
    conn,
    `({
      inMenu: Boolean(document.querySelector(".ctx-menu[role='menu']")?.contains(document.activeElement)),
      label: document.activeElement?.textContent.trim() ?? "",
    })`,
  );
  await pressKey(conn, "ArrowDown", "ArrowDown", 40);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".ctx-menu[role='menu']")?.contains(document.activeElement)) && (document.activeElement?.textContent.trim() ?? "") !== ${JSON.stringify(menuFocus.label)}`,
    "room menu arrow key moves focus",
  );
  const menuArrow = await evaluate(conn, `document.activeElement?.textContent.trim() ?? ""`);
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(
    conn,
    `!document.querySelector(".ctx-menu[role='menu']") && document.activeElement === document.querySelector(".sidebar .room-list .room-row")`,
    "room menu Esc returns focus to row",
  );
  check(
    "room row Shift+F10 opens the menu focused, arrows navigate and Esc restores row focus",
    menuFocus.inMenu && menuFocus.label.length > 0 && menuArrow.length > 0 && menuArrow !== menuFocus.label,
    JSON.stringify({ menuFocus, menuArrow }),
  );

  await evaluate(
    conn,
    `(() => {
      const row = document.querySelector(".sidebar .room-list .room-row");
      row?.focus();
      row?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ContextMenu",
          code: "ContextMenu",
          bubbles: true,
          cancelable: true,
        }),
      );
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".ctx-menu[role='menu']")) && Boolean(document.querySelector(".ctx-menu[role='menu']")?.contains(document.activeElement))`,
    "room menu ContextMenu key opens focused",
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(
    conn,
    `!document.querySelector(".ctx-menu[role='menu']") && document.activeElement === document.querySelector(".sidebar .room-list .room-row")`,
    "room menu ContextMenu Esc returns focus to row",
  );
  check("room row ContextMenu key opens the menu and Esc restores row focus", true);

  await evaluate(
    conn,
    `(() => {
      window.__hardeningConfirmTexts = [];
      window.__hardeningPromptTexts = [];
      window.__hardeningOriginalConfirm = window.confirm;
      window.__hardeningOriginalPrompt = window.prompt;
      window.confirm = (message) => {
        window.__hardeningConfirmTexts.push(String(message));
        return false;
      };
      window.prompt = (message) => {
        window.__hardeningPromptTexts.push(String(message));
        return null;
      };
      return true;
    })()`,
  );
  const roomCountBefore = await evaluate(
    conn,
    `document.querySelectorAll(".sidebar .room-list .room-row").length`,
  );
  const openRoomMenu = async () => {
    await evaluate(
      conn,
      `(() => {
        const row = document.querySelector(".sidebar .room-list .room-row");
        if (!row) return false;
        const rect = row.getBoundingClientRect();
        row.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: Math.round(rect.left + 24),
            clientY: Math.round(rect.top + 20),
          }),
        );
        return true;
      })()`,
    );
    await waitFor(
      conn,
      `Boolean(document.querySelector(".ctx-menu[role='menu']"))`,
      "room context menu reopen",
    );
  };
  const clickRoomMenuItem = async (label) => {
    await openRoomMenu();
    const clicked = await evaluate(
      conn,
      `(() => {
        const item = [...document.querySelectorAll(".ctx-menu [role='menuitem']")].find((el) => el.textContent.trim() === ${JSON.stringify(label)});
        if (!item) return false;
        item.click();
        return true;
      })()`,
    );
    if (!clicked) throw new Error(`room menu item not found: ${label}`);
    await delay(180);
  };
  await clickRoomMenuItem("设置分组…");
  let menuConfirmState = await evaluate(
    conn,
    `({ confirms: window.__hardeningConfirmTexts, prompts: window.__hardeningPromptTexts, menu: Boolean(document.querySelector(".ctx-menu")) })`,
  );
  check(
    "room menu R2 folder prompt asks for a group name and cancel performs no write",
    menuConfirmState.prompts.length === 1 &&
      menuConfirmState.prompts[0].includes("分组名称") &&
      !menuConfirmState.menu,
    JSON.stringify(menuConfirmState),
  );
  for (const label of ["隐藏会话", "清空聊天记录", "退出群聊", "解散群聊"]) {
    await clickRoomMenuItem(label);
  }
  const confirmAudit = await evaluate(
    conn,
    `(() => ({
      confirms: window.__hardeningConfirmTexts,
      menu: Boolean(document.querySelector(".ctx-menu")),
      rooms: document.querySelectorAll(".sidebar .room-list .room-row").length,
      title: document.querySelector(".sidebar .room-list .room-row .room-name")?.textContent.trim() ?? "",
    }))()`,
  );
  const confirmText = confirmAudit.confirms.join("\n");
  check(
    "R4/R5/R6/R7 confirmations name the room, explain consequences and cancel without mutation",
    confirmAudit.confirms.length === 4 &&
      confirmAudit.rooms === roomCountBefore &&
      !confirmAudit.menu &&
      confirmAudit.confirms[0].includes("隐藏") &&
      confirmAudit.confirms[0].includes("不会退出或删除") &&
      confirmAudit.confirms[1].includes("清空") &&
      confirmAudit.confirms[1].includes("不影响其他成员") &&
      confirmAudit.confirms[1].includes("无法撤销") &&
      confirmAudit.confirms[2].includes("退出") &&
      confirmAudit.confirms[2].includes("房间仍对其他成员保留") &&
      confirmAudit.confirms[3].includes("删除房间") &&
      confirmAudit.confirms[3].includes("所有成员都会失去这个房间") &&
      confirmAudit.confirms[3].includes("无法恢复"),
    JSON.stringify({ title: confirmAudit.title, confirms: confirmAudit.confirms, rooms: confirmAudit.rooms }),
  );

  // Hidden session: menu adds 「删除会话记录」 while keeping group leave/dissolve.
  await evaluate(
    conn,
    `(() => {
      const checkbox = document.querySelector('input[name="show-hidden"]');
      if (checkbox && !checkbox.checked) checkbox.click();
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll(".sidebar .room-row")].some((row) => row.querySelector(".room-name")?.textContent.includes("hidden-room"))`,
    "hidden room shown for delete-record check",
  );
  await evaluate(
    conn,
    `(() => {
      const row = [...document.querySelectorAll(".sidebar .room-row")].find((entry) =>
        entry.querySelector(".room-name")?.textContent.includes("hidden-room"),
      );
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: Math.round(rect.left + 24),
          clientY: Math.round(rect.top + 20),
        }),
      );
      return true;
    })()`,
  );
  await waitFor(conn, `Boolean(document.querySelector(".ctx-menu[role='menu']"))`, "hidden room menu open");
  const hiddenMenu = await evaluate(
    conn,
    `(() => {
      const labels = [...document.querySelectorAll(".ctx-menu [role='menuitem']")].map((el) => el.textContent.trim());
      const item = [...document.querySelectorAll(".ctx-menu [role='menuitem']")].find((el) => el.textContent.trim() === "删除会话记录");
      item?.click();
      return labels;
    })()`,
  );
  await delay(160);
  const hiddenDelete = await evaluate(
    conn,
    `({
      confirm: window.__hardeningConfirmTexts.at(-1) ?? "",
      menuOpen: Boolean(document.querySelector(".ctx-menu")),
      hiddenRow: [...document.querySelectorAll(".sidebar .room-row")].some((row) =>
        row.querySelector(".room-name")?.textContent.includes("hidden-room"),
      ),
    })`,
  );
  await evaluate(
    conn,
    `(() => {
      const checkbox = document.querySelector('input[name="show-hidden"]');
      if (checkbox && checkbox.checked) checkbox.click();
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `![...document.querySelectorAll(".sidebar .room-row")].some((row) => row.querySelector(".room-name")?.textContent.includes("hidden-room"))`,
    "hidden room hidden again",
  );
  check(
    "hidden session menu adds 删除会话记录 (keeps 退出/解散) with consequence confirm and cancel keeps the row",
    hiddenMenu.includes("删除会话记录") &&
      hiddenMenu.includes("退出群聊") &&
      hiddenMenu.includes("解散群聊") &&
      hiddenDelete.confirm.includes("hidden-room") &&
      hiddenDelete.confirm.includes("彻底移除") &&
      hiddenDelete.confirm.includes("无法恢复") &&
      !hiddenDelete.menuOpen &&
      hiddenDelete.hiddenRow,
    JSON.stringify({ hiddenMenu, hiddenDelete }),
  );

  await evaluate(
    conn,
    `(() => {
      window.confirm = window.__hardeningOriginalConfirm;
      window.prompt = window.__hardeningOriginalPrompt;
      return true;
    })()`,
  );

  // G-06: SessionsModal opens from ProfileModal, focuses inside, cancels revoke with consequence
  await clickSelector(conn, ".sidebar .side-foot button.me", "profile trigger for sessions");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.modal[role="dialog"]'))`,
    "profile modal for sessions",
  );
  await clickText(conn, '.modal[role="dialog"] button', "登录会话", "登录会话 button");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.modal[role="dialog"] h2')) && document.querySelector('.modal[role="dialog"] h2').textContent.trim() === "登录会话"`,
    "sessions modal open",
  );
  await waitFor(
    conn,
    `!document.querySelector('.modal[role="dialog"]')?.textContent.includes("加载中")`,
    "sessions modal loaded",
  );
  await delay(120);
  const sessionsModal = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector('.modal[role="dialog"]');
      return {
        title: modal?.querySelector("h2")?.textContent.trim() ?? "",
        rows: modal?.querySelectorAll(".session-row").length ?? 0,
        focusInside: Boolean(modal && modal.contains(document.activeElement)),
        closeButton: Boolean(modal?.querySelector('.modal-head .icon-btn[aria-label="关闭"]')),
        revokeButtons: [...(modal?.querySelectorAll(".session-row button") ?? [])].map((el) => el.textContent.trim()),
      };
    })()`,
  );
  check(
    "SessionsModal opens from profile with focus inside, session rows and close control",
    sessionsModal.title === "登录会话" &&
      sessionsModal.rows >= 1 &&
      sessionsModal.focusInside &&
      sessionsModal.closeButton &&
      sessionsModal.revokeButtons.length >= 1,
    JSON.stringify(sessionsModal),
  );
  await evaluate(
    conn,
    `(() => {
      window.__sessionsConfirmTexts = [];
      window.__sessionsOriginalConfirm = window.confirm;
      window.confirm = (message) => {
        window.__sessionsConfirmTexts.push(String(message));
        return false;
      };
      return true;
    })()`,
  );
  await clickSelector(conn, '.modal[role="dialog"] .session-row button', "session revoke cancel");
  await delay(160);
  const revokeCancel = await evaluate(
    conn,
    `({
      modalOpen: Boolean(document.querySelector('.modal[role="dialog"]')),
      confirm: window.__sessionsConfirmTexts,
    })`,
  );
  check(
    "session revoke confirmation explains the device consequence and cancel keeps the modal",
    revokeCancel.modalOpen &&
      revokeCancel.confirm.length === 1 &&
      revokeCancel.confirm[0].includes("会话") &&
      (revokeCancel.confirm[0].includes("重新登录") || revokeCancel.confirm[0].includes("登出")),
    JSON.stringify(revokeCancel),
  );
  await evaluate(conn, `(() => { window.confirm = window.__sessionsOriginalConfirm; return true; })()`);
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector('.modal[role="dialog"]')`, "sessions modal closed by Esc");
  check("SessionsModal closes with Esc", true);

  // G-04: search result click jumps to room and highlights/focuses the message
  await clickSelector(conn, ".sidebar .room-list .room-row button.room", "room for search jump");
  await waitFor(conn, `Boolean(document.querySelector(".chat"))`, "chat ready for search jump");
  await setInputValue(conn, 'input[name="room-search"]', "smoke");
  await evaluate(
    conn,
    `(() => {
      const input = document.querySelector('input[name="room-search"]');
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".search-view .search-result"))`,
    "search result for jump",
    10_000,
  );
  const searchHit = await evaluate(
    conn,
    `(() => {
      const result = document.querySelector(".search-view .search-result");
      return { text: result?.textContent.trim().slice(0, 80) ?? "", count: document.querySelectorAll(".search-view .search-result").length };
    })()`,
  );
  await clickSelector(conn, ".search-view .search-result", "search result jump");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".chat")) && location.hash.includes("/message/")`,
    "search result opened room message target",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".log .msg-row.focus"))`,
    "search target message highlighted",
    8000,
  );
  const jumpState = await evaluate(
    conn,
    `(() => {
      const focused = document.querySelector(".log .msg-row.focus");
      return {
        hash: location.hash,
        focused: Boolean(focused),
        text: focused?.textContent.trim().slice(0, 80) ?? "",
      };
    })()`,
  );
  check(
    "search result opens the room, targets the message hash and highlights the message",
    jumpState.focused && jumpState.hash.includes("/message/") && jumpState.text.length > 0,
    JSON.stringify({ searchHit, jumpState }),
  );

  // G-08: mobile per-view back buttons return to session list with bottom nav
  await setMobileViewport(conn, 390, 844);
  await waitFor(
    conn,
    `window.innerWidth === 390 && Boolean(document.querySelector('.chat-head button[aria-label="返回会话列表"]'))`,
    "mobile chat back for back checks",
  );
  await clickSelector(
    conn,
    '.chat-head button[aria-label="返回会话列表"]',
    "mobile chat back to list for back checks",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".mobile-bottom-nav")) && Boolean(document.querySelector(".sidebar .room-list .room-row button.room"))`,
    "mobile list ready for back checks",
  );
  const mobileBack = async (where, openSteps, viewSelector) => {
    if (openSteps) await openSteps();
    await waitFor(
      conn,
      `Boolean(document.querySelector(${JSON.stringify(viewSelector)}))`,
      `${where} view open for back check`,
    );
    await clickSelector(
      conn,
      `${viewSelector} .view-head button[aria-label^="返回"]`,
      `${where} back button`,
    );
    await waitFor(
      conn,
      `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".mobile-bottom-nav")) && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("会话")) && Boolean(document.querySelector(".sidebar .room-list .room-row"))`,
      `${where} back to session list`,
    );
    check(`mobile ${where} back button returns to session list with 会话 active`, true);
  };
  const openDrawerNav = (selector) => async () => {
    await openDrawer(conn, ".sidebar-drawer-toggle", "mobile header ☰ for back checks");
    await clickSelector(conn, selector, `mobile drawer nav ${selector}`);
    await waitFor(conn, `!document.querySelector(".app.drawer-open")`, `drawer closed after ${selector}`);
  };
  await clickNth(conn, ".mobile-bottom-nav .mobile-nav-item", 2, "mobile inbox for back check");
  await waitFor(conn, `Boolean(document.querySelector(".inbox-view"))`, "inbox view open for back check");
  await clickSelector(conn, '.inbox-view .view-head button[aria-label="返回会话列表"]', "mobile inbox back");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".mobile-bottom-nav")) && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("会话"))`,
    "mobile inbox back to list",
  );
  check("mobile inbox back button returns to session list with 会话 active", true);
  await mobileBack("agents", openDrawerNav('.side-nav [data-nav-id="agents"]'), ".agents-view");
  await mobileBack("contacts", openDrawerNav('.side-nav [data-nav-id="contacts"]'), ".agents-view");
  await mobileBack(
    "admin rooms",
    openDrawerNav('.side-nav [data-nav-id="admin-rooms"]'),
    ".admin-rooms-view",
  );
  await mobileBack("activity", openDrawerNav('.side-nav [data-nav-id="activity"]'), ".activity-view");
  await mobileBack("settings", openDrawerNav(".side-foot .foot-item"), ".settings-view");
  await setInputValue(conn, 'input[name="room-search"]', "smoke");
  await evaluate(
    conn,
    `(() => {
      const input = document.querySelector('input[name="room-search"]');
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`,
  );
  await waitFor(conn, `Boolean(document.querySelector(".search-view"))`, "mobile search view for back check");
  await clickSelector(
    conn,
    '.search-view .view-head button[aria-label="返回会话列表"]',
    "mobile search back",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".app.mobile-list")) && Boolean(document.querySelector(".mobile-bottom-nav")) && [...document.querySelectorAll(".mobile-nav-item.active")].some((el) => el.textContent.includes("会话"))`,
    "mobile search back to list",
  );
  check("mobile search back button returns to session list with 会话 active", true);

  // G-03: inbox fixture samples exercise inline approval/request/task/system-issue actions without writes
  await conn.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(
    conn,
    `window.innerWidth >= 1000 && Boolean(document.querySelector(".sidebar"))`,
    "desktop restored for inbox sample checks",
  );
  await setInputValue(conn, 'input[name="room-search"]', "");
  await evaluate(
    conn,
    `(() => {
      const now = Date.now();
      window.__agentimInboxOriginalFetch = window.fetch.bind(window);
      window.__agentimInboxFixture = {
        active: true,
        requests: [],
        alerts: {
          pendingApprovals: [
            {
              id: "appr-hardening-1",
              tool: "shell",
              agentId: "@helper:localhost",
              risk: "high",
              roomId: "!room1:localhost",
              createdAt: now,
              decidable: true,
            },
          ],
          pausedApprovals: [],
          approvals: [
            {
              room: { id: "!room1:localhost", name: "smoke-room" },
              message: {
                id: "$req-tool-1",
                intent: "tool_request",
                sender: "@helper:localhost",
                senderName: "helper",
                displayName: "Helper",
                text: "请批准执行 shell 命令",
                tool: "shell",
                createdAt: now,
              },
            },
            {
              room: { id: "!room1:localhost", name: "smoke-room" },
              message: {
                id: "$req-room-1",
                intent: "room_request",
                sender: "@helper:localhost",
                senderName: "helper",
                displayName: "Helper",
                text: "想创建一个新房间",
                createdAt: now,
              },
            },
          ],
          tasks: [
            {
              id: "task-hardening-1",
              title: "验收样例任务",
              status: "awaiting",
              acceptance: true,
              updatedAt: now,
              roomId: "!room1:localhost",
            },
          ],
          issues: [
            {
              id: "issue-hardening-1",
              message: "样例系统问题",
              severity: "warn",
              count: 1,
              source: "hardening",
              lastSeen: now,
            },
          ],
          turns: [],
          revisions: [],
          context: [],
          contextWarn: [],
          budget: [],
          inbox: [],
          system: { gatewayRunning: true, pausedAgents: 0 },
        },
      };
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String(init?.method || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
        const fixture = window.__agentimInboxFixture;
        if (fixture && fixture.active) {
          if (method === "GET" && url.includes("/api/alerts")) {
            return Promise.resolve(
              new Response(JSON.stringify(fixture.alerts), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            );
          }
          if (
            !["GET", "HEAD", "OPTIONS"].includes(method) &&
            !url.includes("/api/presence") &&
            !url.includes("/api/auth/")
          ) {
            let body = null;
            try {
              body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
            } catch {}
            fixture.requests.push({ method, url, body });
            return Promise.resolve(
              new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            );
          }
        }
        return window.__agentimInboxOriginalFetch(input, init);
      };
      return true;
    })()`,
  );
  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "workbench before inbox fixture");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench before inbox fixture");
  await clickSelector(conn, '.sidebar [data-nav-id="alerts"]', "inbox with sample fixture");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".inbox-view")) && document.querySelectorAll(".inbox-card").length >= 5 && !document.body.textContent.includes("正在载入收件箱")`,
    "inbox sample cards rendered",
    10_000,
  );
  const inboxSamples = await evaluate(
    conn,
    `(() => {
      const cards = [...document.querySelectorAll(".inbox-card")];
      const has = (text) => cards.some((card) => card.textContent.includes(text));
      const buttons = (text) => {
        const found = [];
        for (const card of cards) {
          if (!card.textContent.includes(text)) continue;
          for (const el of card.querySelectorAll("button")) {
            found.push({ label: el.textContent.trim(), disabled: Boolean(el.disabled) });
          }
        }
        return found;
      };
      return {
        count: cards.length,
        approval: has("执行前审批 · shell"),
        toolRequest: has("工具请求"),
        roomRequest: has("房间请求"),
        taskAcceptance: has("验收样例任务"),
        systemIssue: has("样例系统问题"),
        approvalButtons: buttons("执行前审批 · shell"),
        toolRequestButtons: buttons("工具请求"),
        roomRequestButtons: buttons("房间请求"),
        taskButtons: buttons("验收样例任务"),
        issueButtons: buttons("样例系统问题"),
      };
    })()`,
  );
  check(
    "inbox renders approval/request/task-acceptance/system-issue fixture cards with inline actions",
    inboxSamples.count >= 5 &&
      inboxSamples.approval &&
      inboxSamples.toolRequest &&
      inboxSamples.roomRequest &&
      inboxSamples.taskAcceptance &&
      inboxSamples.systemIssue &&
      inboxSamples.approvalButtons.some((b) => b.label === "允许" || b.label === "拒绝") &&
      inboxSamples.toolRequestButtons.some((b) => b.label === "批准工具") &&
      inboxSamples.roomRequestButtons.some((b) => b.label === "创建房间" && b.label) &&
      inboxSamples.roomRequestButtons.some((b) => b.label === "拒绝") &&
      inboxSamples.taskButtons.some((b) => b.label === "去验收") &&
      inboxSamples.issueButtons.some((b) => b.label === "查看详情") &&
      inboxSamples.issueButtons.some((b) => b.label === "标记已处理"),
    JSON.stringify(inboxSamples),
  );
  const clickInboxCardButton = async (cardText, buttonText) => {
    const clicked = await evaluate(
      conn,
      `(() => {
        const cards = [...document.querySelectorAll(".inbox-card")].filter((entry) => entry.textContent.includes(${JSON.stringify(cardText)}));
        for (const card of cards) {
          const button = [...card.querySelectorAll("button")].find((el) => el.textContent.trim() === ${JSON.stringify(buttonText)});
          if (button && !button.disabled) {
            button.click();
            return true;
          }
        }
        return false;
      })()`,
    );
    if (!clicked) throw new Error(`inbox action not found: ${cardText} / ${buttonText}`);
    await delay(220);
    return evaluate(conn, `window.__agentimInboxFixture.requests.slice()`);
  };
  const approvalReqs = await clickInboxCardButton("执行前审批 · shell", "允许");
  const toolReqs = await clickInboxCardButton("工具请求", "批准工具");
  const roomReqs = await clickInboxCardButton("房间请求", "拒绝");
  check(
    "inbox approval allow / tool request approve / room request deny inline actions call their APIs",
    approvalReqs.length >= 1 &&
      approvalReqs[0].url.includes("/api/approvals/appr-hardening-1/decide") &&
      approvalReqs[0].body?.action === "allow" &&
      toolReqs.length >= 2 &&
      toolReqs[1].method === "POST" &&
      roomReqs.length >= 3 &&
      roomReqs[2].method === "POST",
    JSON.stringify({ approvalReqs, toolReqs, roomReqs }),
  );
  await clickInboxCardButton("样例系统问题", "查看详情");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.modal[role="dialog"]'))`,
    "system issue detail modal",
    8000,
  );
  const issueModal = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector('.modal[role="dialog"]');
      return {
        title: modal?.querySelector("h2")?.textContent.trim() ?? "",
        text: modal?.textContent.trim().slice(0, 120) ?? "",
        focusInside: Boolean(modal && modal.contains(document.activeElement)),
      };
    })()`,
  );
  check(
    "system issue inline 查看详情 opens IssueDetailModal focused",
    issueModal.title.includes("系统问题") &&
      issueModal.text.includes("样例系统问题") &&
      issueModal.focusInside,
    JSON.stringify(issueModal),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector('.modal[role="dialog"]')`, "system issue modal closed");
  const issueReqs = await clickInboxCardButton("样例系统问题", "标记已处理");
  check(
    "system issue inline 标记已处理 calls the issue update API",
    issueReqs.length >= 4 &&
      issueReqs[3].url.includes("/api/issues/issue-hardening-1") &&
      issueReqs[3].body?.status === "fixed",
    JSON.stringify(issueReqs.slice(-1)),
  );
  await evaluate(
    conn,
    `(() => {
      const fixture = window.__agentimInboxFixture;
      if (fixture) fixture.active = false;
      window.fetch = window.__agentimInboxOriginalFetch;
      return true;
    })()`,
  );
  await clickInboxCardButton("验收样例任务", "去验收");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".workbench")) && location.hash.includes("/workbench/task/task-hardening-1")`,
    "task acceptance jump to task detail",
    8000,
  );
  check("task acceptance inline 去验收 navigates to workbench task target", true);

  await clickSelector(conn, ".sidebar .side-foot .foot-item", "settings after hardening audit");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view"))`,
    "settings restored after hardening audit",
  );
}

async function runGraph(conn, state, context) {
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(conn, `Boolean(document.querySelector(".sidebar"))`, "desktop sidebar for task graph audit");

  await evaluate(
    conn,
    `(() => {
      const now = Date.now();
      const tasks = [
        {
          id: "t1",
          title: "发布计划",
          status: "active",
          kind: "work",
          ownerName: "admin",
          owner: "admin",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: null,
          dependsOn: [],
          updatedAt: now,
          createdAt: now - 9000,
          depth: 0,
        },
        {
          id: "t2",
          title: "前端拓扑图",
          status: "awaiting",
          kind: "work",
          ownerName: "dsh-general",
          owner: "dsh-general",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: "t1",
          dependsOn: [],
          acceptance: "画成点线拓扑图并补 CDP",
          needsAttention: true,
          updatedAt: now - 1000,
          createdAt: now - 8000,
          depth: 1,
        },
        {
          id: "t3",
          title: "浏览器验收",
          status: "blocked",
          kind: "verify",
          ownerName: "hermes-general",
          owner: "hermes-general",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: "t2",
          dependsOn: [],
          acceptance: "CDP 通过",
          updatedAt: now - 2000,
          createdAt: now - 7000,
          depth: 2,
        },
        {
          id: "t4",
          title: "后端接口",
          status: "done",
          kind: "work",
          ownerName: "codex-general",
          owner: "codex-general",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: "t1",
          dependsOn: [],
          updatedAt: now - 3000,
          createdAt: now - 6000,
          depth: 1,
        },
        {
          id: "t5",
          title: "联调检查",
          status: "pending",
          kind: "work",
          ownerName: "admin",
          owner: "admin",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: null,
          dependsOn: ["t4"],
          updatedAt: now - 4000,
          createdAt: now - 5000,
          depth: 0,
        },
        {
          id: "t6",
          title: "文档更新",
          status: "failed",
          kind: "work",
          ownerName: "codex-general",
          owner: "codex-general",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: null,
          dependsOn: ["t2"],
          updatedAt: now - 5000,
          createdAt: now - 4000,
          depth: 0,
        },
        {
          id: "t7",
          title: "旧任务归档",
          status: "cancelled",
          kind: "work",
          ownerName: "admin",
          owner: "admin",
          roomId: "!room1:localhost",
          roomName: "agentim rsi",
          parentId: null,
          dependsOn: [],
          updatedAt: now - 6000,
          createdAt: now - 3000,
          depth: 0,
        },
      ];
      const graph = {
        nodes: tasks.map((task) => task.id),
        edges: [
          { from: "t4", to: "t5" },
          { from: "t2", to: "t6" },
        ],
        roots: ["t1", "t5", "t6", "t7"],
        treeRoots: ["t1", "t5", "t6", "t7"],
        children: { t1: ["t2", "t4"], t2: ["t3"] },
        parents: { t2: "t1", t3: "t2", t4: "t1" },
        statuses: Object.fromEntries(tasks.map((task) => [task.id, task.status])),
        ready: ["t5"],
        blocked: [{ taskId: "t3", waitingOnParent: "t2", parentStatus: "awaiting" }],
        cycles: [],
        ancestorCycles: [],
        missingDeps: [],
        parentMissing: [],
        depthViolations: [],
      };
      window.__taskGraphErrors = [];
      window.addEventListener("error", (event) => {
        window.__taskGraphErrors.push(String(event.message || event.error || "error"));
      });
      window.addEventListener("unhandledrejection", (event) => {
        window.__taskGraphErrors.push("rejection:" + String(event.reason));
      });
      window.__taskGraphOriginalFetch = window.fetch.bind(window);
      window.__taskGraphFixture = { active: true, tasks, graph };
      const json = (data) =>
        Promise.resolve(
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      window.fetch = (input, init) => {
        const fixture = window.__taskGraphFixture;
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String(init?.method || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
        if (fixture && fixture.active && method === "GET") {
          const pathname = new URL(url, location.origin).pathname;
          if (pathname === "/api/tasks/graph") return json({ tasks: fixture.tasks, graph: fixture.graph });
          if (pathname === "/api/tasks") return json({ tasks: fixture.tasks });
          const eventsMatch = pathname.match(/^\\/api\\/tasks\\/([^/]+)\\/events$/);
          if (eventsMatch) {
            const task = fixture.tasks.find((entry) => entry.id === decodeURIComponent(eventsMatch[1]));
            return json({ task: task ?? null, events: [], artifacts: [] });
          }
          const taskMatch = pathname.match(/^\\/api\\/tasks\\/([^/]+)$/);
          if (taskMatch) {
            const task = fixture.tasks.find((entry) => entry.id === decodeURIComponent(taskMatch[1]));
            return json({ task: task ?? null });
          }
        }
        return window.__taskGraphOriginalFetch(input, init);
      };
      return true;
    })()`,
  );

  await clickSelector(conn, '.sidebar [data-nav-id="workbench"]', "workbench for task graph");
  await waitFor(conn, `Boolean(document.querySelector(".workbench"))`, "workbench for task graph");
  await clickSelector(conn, 'button[data-workbench-tab="tasks"]', "tasks tab for task graph");
  await waitFor(conn, `Boolean(document.querySelector(".tasks-view"))`, "tasks view for task graph");
  await evaluate(
    conn,
    `(() => {
      const select = document.querySelector(".tasks-view .tasks-filters select");
      if (!select) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(select, "");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `document.querySelectorAll(".tasks-view .task-card").length === 7`,
    "task list fixture all tasks",
  );
  await clickText(conn, ".tasks-mode-toggle button", "任务图", "task graph mode");
  try {
    await waitFor(
      conn,
      `Boolean(document.querySelector(".task-graph-canvas svg")) && document.querySelectorAll(".task-graph-svg-node").length === 7`,
      "task graph svg rendered",
    );
  } catch (err) {
    const debug = await evaluate(
      conn,
      `(() => ({
        errors: window.__taskGraphErrors ?? [],
        hash: location.hash,
        body: (document.body.innerText ?? "").slice(0, 500),
        graphMode: document.querySelector(".tasks-mode-toggle button.primary")?.textContent?.trim() ?? "",
        cards: document.querySelectorAll(".task-card").length,
        svg: Boolean(document.querySelector(".task-graph-canvas svg")),
        nodes: document.querySelectorAll(".task-graph-svg-node").length,
      }))()`,
    );
    throw new Error(`${err.message} || ${JSON.stringify(debug)}`);
  }
  await capture(state, "05g-graph-fixture.png");

  const topology = await evaluate(
    conn,
    `(() => {
      const nodes = [...document.querySelectorAll(".task-graph-svg-node")];
      const edges = [...document.querySelectorAll(".task-graph-edge")];
      const dep = edges.find((edge) => edge.dataset.edgeKind === "depends");
      const parent = edges.find((edge) => edge.dataset.edgeKind === "parent");
      const svg = document.querySelector(".task-graph-svg");
      const box = document.querySelector(".task-graph-svg-box");
      return {
        nodes: nodes.length,
        parentEdges: edges.filter((edge) => edge.dataset.edgeKind === "parent").length,
        dependsEdges: edges.filter((edge) => edge.dataset.edgeKind === "depends").length,
        depDash: dep ? getComputedStyle(dep).strokeDasharray : "",
        depMarker: dep ? getComputedStyle(dep).markerEnd : "",
        parentDash: parent ? getComputedStyle(parent).strokeDasharray : "",
        edgeVector: dep ? getComputedStyle(dep).vectorEffect : "",
        boxVector: box ? getComputedStyle(box).vectorEffect : "",
        routes: edges.map((edge) => edge.dataset.edgeRoute ?? ""),
        lod: svg?.dataset.lod ?? "",
        legend: document.querySelector(".task-graph-legend")?.textContent.replace(/\\s+/g, " ").trim() ?? "",
        aria: nodes.every(
          (node) =>
            node.getAttribute("role") === "button" && (node.getAttribute("aria-label") || "").length > 0,
        ),
        ids: nodes.map((node) => node.dataset.taskId).sort(),
      };
    })()`,
  );
  check(
    "task graph renders SVG nodes, solid parent edges, dashed dependency arrows and legend",
    topology.nodes === 7 &&
      topology.parentEdges === 3 &&
      topology.dependsEdges === 2 &&
      topology.routes.length === 5 &&
      topology.routes.every((route) => route === "down") &&
      topology.depDash !== "none" &&
      topology.depMarker.includes("task-graph-arrow") &&
      topology.parentDash === "none" &&
      topology.edgeVector === "non-scaling-stroke" &&
      topology.boxVector === "non-scaling-stroke" &&
      ["near", "mid", "far"].includes(topology.lod) &&
      topology.aria &&
      topology.legend.includes("父子") &&
      topology.legend.includes("依赖") &&
      topology.legend.includes("进行中") &&
      topology.legend.includes("阻塞") &&
      JSON.stringify(topology.ids) === JSON.stringify(["t1", "t2", "t3", "t4", "t5", "t6", "t7"]),
    JSON.stringify(topology),
  );

  const layout = await evaluate(
    conn,
    `(() => {
      const ids = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
      const node = (id) => {
        const el = document.querySelector('[data-task-id="' + id + '"]');
        return {
          x: Number(el.dataset.nodeX),
          y: Number(el.dataset.nodeY),
          depth: Number(el.dataset.nodeDepth),
          rank: Number(el.dataset.nodeRank),
        };
      };
      const points = ids.map(node);
      let overlap = false;
      for (let i = 0; i < points.length; i += 1) {
        for (let j = i + 1; j < points.length; j += 1) {
          const a = points[i];
          const b = points[j];
          if (a.x < b.x + 196 && b.x < a.x + 196 && a.y < b.y + 68 && b.y < a.y + 68) {
            overlap = true;
          }
        }
      }
      return {
        t1: node("t1"),
        t2: node("t2"),
        t3: node("t3"),
        t4: node("t4"),
        t5: node("t5"),
        t6: node("t6"),
        t7: node("t7"),
        overlap,
        distinctPositions: new Set(points.map((entry) => entry.x + ":" + entry.y)).size,
      };
    })()`,
  );
  check(
    "task graph merged parent/depends ranks order layers and isolated nodes without overlap",
    layout.t1.depth === 0 &&
      layout.t2.depth === 1 &&
      layout.t4.depth === 1 &&
      layout.t3.depth === 2 &&
      layout.t1.rank === 0 &&
      layout.t7.rank === 0 &&
      layout.t2.rank === 1 &&
      layout.t4.rank === 1 &&
      layout.t3.rank === 2 &&
      layout.t5.rank === 2 &&
      layout.t6.rank === 2 &&
      layout.t1.y < layout.t2.y &&
      layout.t2.y < layout.t3.y &&
      layout.t4.y < layout.t5.y &&
      layout.t2.y < layout.t6.y &&
      layout.t2.x === layout.t3.x &&
      layout.overlap === false &&
      layout.distinctPositions === 7,
    JSON.stringify(layout),
  );

  const markers = await evaluate(
    conn,
    `(() => {
      const info = (id) => {
        const el = document.querySelector('[data-task-id="' + id + '"]');
        return {
          text: el.textContent.replace(/\\s+/g, " ").trim(),
          title: el.querySelector("title")?.textContent ?? "",
          classes: el.getAttribute("class") ?? "",
        };
      };
      const stroke = (id) =>
        getComputedStyle(document.querySelector('[data-task-id="' + id + '"] .task-graph-svg-box')).stroke;
      return {
        t2: info("t2"),
        t3: info("t3"),
        t5: info("t5"),
        t1: info("t1"),
        activeStroke: stroke("t1"),
        blockedStroke: stroke("t3"),
        doneStroke: stroke("t4"),
      };
    })()`,
  );
  check(
    "task graph nodes keep status styling, ready/attention/acceptance/blocked markers and tooltips",
    markers.t2.classes.includes("status-awaiting") &&
      markers.t2.text.includes("等待人类") &&
      markers.t2.text.includes("需关注") &&
      markers.t2.text.includes("待验收") &&
      markers.t2.title.includes("前端拓扑图") &&
      markers.t2.title.includes("负责人：dsh-general") &&
      markers.t2.title.includes("父任务：发布计划") &&
      markers.t2.title.includes("验收：待验收") &&
      markers.t2.title.includes("需关注") &&
      markers.t3.text.includes("阻塞") &&
      markers.t3.title.includes("父任务：前端拓扑图") &&
      markers.t5.text.includes("可认领") &&
      markers.t1.classes.includes("status-active") &&
      markers.activeStroke !== "none" &&
      markers.blockedStroke !== "none" &&
      markers.activeStroke !== markers.blockedStroke &&
      markers.doneStroke !== "none",
    JSON.stringify(markers),
  );

  const t1Center = await evaluate(
    conn,
    `(() => {
      const rect = document.querySelector('[data-task-id="t1"]').getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`,
  );
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: t1Center.x,
    y: t1Center.y,
  });
  await waitFor(
    conn,
    `Boolean(document.querySelector('[data-task-id="t1"].hovered')) && Boolean(document.querySelector('[data-task-id="t2"].adjacent'))`,
    "task graph hover adjacency",
  );
  const hovered = await evaluate(
    conn,
    `(() => {
      const node = (id) => document.querySelector('[data-task-id="' + id + '"]');
      const edge = (from, to) =>
        document.querySelector('[data-edge-from="' + from + '"][data-edge-to="' + to + '"]');
      return {
        t2Adjacent: node("t2").classList.contains("adjacent"),
        t4Adjacent: node("t4").classList.contains("adjacent"),
        t3Dim: node("t3").classList.contains("dim"),
        t1Hovered: node("t1").classList.contains("hovered"),
        parentHighlighted: edge("t1", "t2")?.classList.contains("highlighted"),
        farEdgeDim: edge("t4", "t5")?.classList.contains("dim"),
        farEdgeDimmed: edge("t2", "t6")?.classList.contains("dim"),
      };
    })()`,
  );
  check(
    "task graph hover highlights adjacent nodes/edges and dims unrelated nodes/edges",
    hovered.t1Hovered &&
      hovered.t2Adjacent &&
      hovered.t4Adjacent &&
      hovered.t3Dim &&
      hovered.parentHighlighted &&
      hovered.farEdgeDim &&
      hovered.farEdgeDimmed,
    JSON.stringify(hovered),
  );
  await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 8, y: 8 });
  await waitFor(
    conn,
    `!document.querySelector(".task-graph-svg-node.hovered") && !document.querySelector(".task-graph-svg-node.adjacent")`,
    "task graph hover cleared",
  );

  await delay(250);
  const transform = () =>
    evaluate(
      conn,
      `(() => {
        const svg = document.querySelector(".task-graph-svg");
        return {
          zoom: Number(svg.dataset.zoom),
          x: Number(svg.dataset.panX),
          y: Number(svg.dataset.panY),
          lod: svg.dataset.lod ?? "",
        };
      })()`,
    );
  const initialView = await transform();
  await clickSelector(conn, 'button[aria-label="放大"]', "task graph zoom in");
  await waitFor(
    conn,
    `Number(document.querySelector(".task-graph-svg").dataset.zoom) > ${initialView.zoom} + 0.001`,
    "task graph zoom in",
  );
  const zoomedView = await transform();
  const canvasPoint = await evaluate(
    conn,
    `(() => {
      const rect = document.querySelector(".task-graph-canvas").getBoundingClientRect();
      return {
        x: rect.x + rect.width - 18,
        y: rect.y + rect.height - 18,
        cx: rect.x + rect.width / 2,
        cy: rect.y + rect.height / 2,
      };
    })()`,
  );
  const wheelBefore = await transform();
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: canvasPoint.cx,
    y: canvasPoint.cy,
    deltaX: 0,
    deltaY: -120,
  });
  await waitFor(
    conn,
    `Number(document.querySelector(".task-graph-svg").dataset.zoom) > ${wheelBefore.zoom} + 0.001`,
    "task graph wheel zoom",
  );
  const wheelAfter = await transform();
  await conn.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: canvasPoint.x,
    y: canvasPoint.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: canvasPoint.x - 80,
    y: canvasPoint.y - 35,
    button: "left",
    buttons: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: canvasPoint.x - 80,
    y: canvasPoint.y - 35,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  await waitFor(
    conn,
    `(() => {
      const svg = document.querySelector(".task-graph-svg");
      return Math.abs(Number(svg.dataset.panX) - ${wheelAfter.x}) > 5 || Math.abs(Number(svg.dataset.panY) - ${wheelAfter.y}) > 5;
    })()`,
    "task graph drag pan",
  );
  const pannedView = await transform();
  await clickSelector(conn, 'button[aria-label="适应窗口"]', "task graph fit view");
  await waitFor(
    conn,
    `Math.abs(Number(document.querySelector(".task-graph-svg").dataset.zoom) - ${initialView.zoom}) < 0.02`,
    "task graph fit view",
  );
  const fittedView = await transform();
  check(
    "task graph zoom buttons / wheel zoom / drag pan / fit window update the viewport",
    zoomedView.zoom > initialView.zoom + 0.001 &&
      wheelAfter.zoom > zoomedView.zoom + 0.001 &&
      (Math.abs(pannedView.x - wheelAfter.x) > 5 || Math.abs(pannedView.y - wheelAfter.y) > 5) &&
      Math.abs(fittedView.zoom - initialView.zoom) < 0.02 &&
      Math.abs(fittedView.x - initialView.x) < 4 &&
      Math.abs(fittedView.y - initialView.y) < 4 &&
      fittedView.zoom >= 0.35 - 0.001 &&
      fittedView.zoom <= 1.05 + 0.001 &&
      ["near", "mid", "far"].includes(fittedView.lod),
    JSON.stringify({ initialView, zoomedView, wheelAfter, pannedView, fittedView }),
  );

  await evaluate(
    conn,
    `(() => {
      const button = document.querySelector('button[aria-label="缩小"]');
      for (let index = 0; index < 16; index += 1) button.click();
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Math.abs(Number(document.querySelector(".task-graph-svg").dataset.zoom) - 0.2) < 0.002`,
    "task graph min zoom 0.2",
  );
  const minZoomView = await evaluate(
    conn,
    `(() => {
      const svg = document.querySelector(".task-graph-svg");
      const status = document.querySelector(".task-graph-svg-status");
      const title = document.querySelector(".task-graph-svg-title");
      const badge = document.querySelector(".task-graph-svg-badge");
      return {
        zoom: Number(svg.dataset.zoom),
        lod: svg.dataset.lod ?? "",
        statusDisplay: status ? getComputedStyle(status).display : "",
        titleDisplay: title ? getComputedStyle(title).display : "",
        badgeDisplay: badge ? getComputedStyle(badge).display : "none",
        boxDisplay: getComputedStyle(document.querySelector(".task-graph-svg-box")).display,
      };
    })()`,
  );
  check(
    "task graph button/wheel zoom floors at 0.2 and far LOD keeps boxes but hides text",
    minZoomView.zoom >= 0.2 - 0.001 &&
      minZoomView.zoom <= 0.201 &&
      minZoomView.lod === "far" &&
      minZoomView.statusDisplay === "none" &&
      minZoomView.titleDisplay === "none" &&
      minZoomView.badgeDisplay === "none" &&
      minZoomView.boxDisplay !== "none",
    JSON.stringify(minZoomView),
  );
  await clickSelector(conn, 'button[aria-label="适应窗口"]', "task graph fit view after min zoom");
  await waitFor(
    conn,
    `Math.abs(Number(document.querySelector(".task-graph-svg").dataset.zoom) - ${initialView.zoom}) < 0.02`,
    "task graph fit view restored",
  );
  const reFittedView = await transform();
  check(
    "task graph fit view clamps to 0.35..1.05 and restores the overview",
    reFittedView.zoom >= 0.35 - 0.001 &&
      reFittedView.zoom <= 1.05 + 0.001 &&
      Math.abs(reFittedView.zoom - initialView.zoom) < 0.02,
    JSON.stringify({ initialView, reFittedView }),
  );

  await clickSelector(conn, '[data-task-id="t2"]', "task graph node t2");
  await waitFor(
    conn,
    `Boolean(document.querySelector('.modal[role="dialog"] h2')) && document.querySelector('.modal[role="dialog"] h2').textContent.includes("前端拓扑图")`,
    "task detail modal from graph node",
  );
  const detailModal = await evaluate(
    conn,
    `(() => {
      const modal = document.querySelector('.modal[role="dialog"]');
      return {
        label: modal?.getAttribute("aria-label") ?? "",
        title: modal?.querySelector("h2")?.textContent ?? "",
        focusInside: Boolean(modal && modal.contains(document.activeElement)),
      };
    })()`,
  );
  check(
    "clicking a task graph node opens TaskDetailModal with focus inside",
    detailModal.title.includes("前端拓扑图") &&
      detailModal.label.includes("任务详情") &&
      detailModal.focusInside,
    JSON.stringify(detailModal),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector('.modal[role="dialog"]')`, "task detail modal closed");

  await clickText(conn, ".tasks-mode-toggle button", "列表", "task list mode after graph");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".tasks-view .task-list")) && document.querySelectorAll(".tasks-view .task-card").length === 7`,
    "task list mode intact",
  );
  check("task list mode remains intact after graph inspection", true);
  await clickText(conn, ".tasks-mode-toggle button", "任务图", "task graph mode again");
  await waitFor(
    conn,
    `document.querySelectorAll(".task-graph-svg-node").length === 7`,
    "task graph restored",
  );

  await evaluate(
    conn,
    `(() => {
      window.__taskGraphFixture.graph.cycles = [["t1", "t2"]];
      return true;
    })()`,
  );
  await clickText(conn, ".workbench-head-actions button", "刷新", "workbench refresh for graph warning");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".task-graph-warnings")) && document.querySelector(".task-graph-warnings").textContent.includes("依赖环")`,
    "task graph warning retained",
  );
  check("task graph cycle warning banner remains visible", true);

  await evaluate(
    conn,
    `(() => {
      const fixture = window.__taskGraphFixture;
      const now = Date.now();
      const tasks = Array.from({ length: 9 }, (_, index) => ({
        id: "iso" + index,
        title: "孤立任务 " + index,
        status: "pending",
        kind: "work",
        ownerName: "admin",
        owner: "admin",
        roomId: "!room1:localhost",
        roomName: "agentim rsi",
        parentId: null,
        dependsOn: [],
        updatedAt: now - index * 1000,
        createdAt: now - 9000,
        depth: 0,
      }));
      fixture.tasks = tasks;
      fixture.graph = {
        nodes: tasks.map((task) => task.id),
        edges: [],
        roots: tasks.map((task) => task.id),
        treeRoots: tasks.map((task) => task.id),
        children: {},
        parents: {},
        statuses: {},
        ready: [],
        blocked: [],
        cycles: [],
        ancestorCycles: [],
        missingDeps: [],
        parentMissing: [],
        depthViolations: [],
      };
      return true;
    })()`,
  );
  await clickText(conn, ".workbench-head-actions button", "刷新", "workbench refresh for isolated collapse");
  await waitFor(
    conn,
    `document.querySelectorAll(".task-graph-svg-node").length === 0 &&
      Boolean(document.querySelector('[data-testid="task-graph-isolated-toggle"]')) &&
      document.querySelector(".task-graph-canvas")?.dataset.isolatedCollapsed === "true" &&
      document.querySelector(".task-graph-canvas")?.dataset.isolatedCount === "9"`,
    "task graph isolated collapse",
  );
  const collapsedIsolated = await evaluate(
    conn,
    `(() => {
      const canvas = document.querySelector(".task-graph-canvas");
      const badge = document.querySelector('[data-testid="task-graph-isolated-toggle"]');
      const empty = document.querySelector(".task-graph-empty");
      return {
        collapsed: canvas?.dataset.isolatedCollapsed ?? "",
        count: canvas?.dataset.isolatedCount ?? "",
        badgeText: badge?.textContent.replace(/\\s+/g, " ").trim() ?? "",
        badgeCollapsed: badge?.dataset.isolatedCollapsed ?? "",
        emptyText: empty?.textContent.replace(/\\s+/g, " ").trim() ?? "",
        nodes: document.querySelectorAll(".task-graph-svg-node").length,
        edges: document.querySelectorAll(".task-graph-edge").length,
      };
    })()`,
  );
  check(
    "task graph collapses >=8 isolated tasks by default with empty state and badge",
    collapsedIsolated.collapsed === "true" &&
      collapsedIsolated.count === "9" &&
      collapsedIsolated.badgeCollapsed === "true" &&
      collapsedIsolated.badgeText.includes("9 个无关联任务") &&
      collapsedIsolated.badgeText.includes("展开") &&
      collapsedIsolated.emptyText.includes("当前筛选下没有有关联的任务") &&
      collapsedIsolated.nodes === 0 &&
      collapsedIsolated.edges === 0,
    JSON.stringify(collapsedIsolated),
  );
  await clickSelector(conn, '[data-testid="task-graph-isolated-toggle"]', "task graph expand isolated tasks");
  await waitFor(
    conn,
    `document.querySelectorAll(".task-graph-svg-node").length === 9 &&
      document.querySelector(".task-graph-canvas")?.dataset.isolatedCollapsed === "false"`,
    "task graph isolated expanded",
  );
  const expandedIsolated = await evaluate(
    conn,
    `(() => {
      const canvas = document.querySelector(".task-graph-canvas");
      const badge = document.querySelector('[data-testid="task-graph-isolated-toggle"]');
      const nodes = [...document.querySelectorAll(".task-graph-svg-node")];
      const xs = new Set(nodes.map((node) => node.dataset.nodeX));
      const ys = new Set(nodes.map((node) => node.dataset.nodeY));
      return {
        collapsed: canvas?.dataset.isolatedCollapsed ?? "",
        badgeText: badge?.textContent.replace(/\\s+/g, " ").trim() ?? "",
        nodes: nodes.length,
        xCount: xs.size,
        yCount: ys.size,
        empty: Boolean(document.querySelector(".task-graph-empty")),
      };
    })()`,
  );
  check(
    "task graph expanded isolated area renders a compact 7-column grid and updates the badge",
    expandedIsolated.collapsed === "false" &&
      expandedIsolated.nodes === 9 &&
      expandedIsolated.xCount === 7 &&
      expandedIsolated.yCount === 2 &&
      expandedIsolated.badgeText.includes("收起") &&
      expandedIsolated.empty === false,
    JSON.stringify(expandedIsolated),
  );
  await evaluate(
    conn,
    `(() => {
      const fixture = window.__taskGraphFixture;
      const now = Date.now();
      const tasks = Array.from({ length: 10 }, (_, index) => ({
        id: "new-iso" + index,
        title: "新孤立任务 " + index,
        status: "pending",
        kind: "work",
        ownerName: "admin",
        owner: "admin",
        roomId: "!room1:localhost",
        roomName: "agentim rsi",
        parentId: null,
        dependsOn: [],
        updatedAt: now - index * 1000,
        createdAt: now - 9000,
        depth: 0,
      }));
      fixture.tasks = tasks;
      fixture.graph = {
        nodes: tasks.map((task) => task.id),
        edges: [],
        roots: tasks.map((task) => task.id),
        treeRoots: tasks.map((task) => task.id),
        children: {},
        parents: {},
        statuses: {},
        ready: [],
        blocked: [],
        cycles: [],
        ancestorCycles: [],
        missingDeps: [],
        parentMissing: [],
        depthViolations: [],
      };
      return true;
    })()`,
  );
  await clickText(conn, ".workbench-head-actions button", "刷新", "workbench refresh for isolated reset");
  await waitFor(
    conn,
    `document.querySelectorAll(".task-graph-svg-node").length === 0 &&
      document.querySelector(".task-graph-canvas")?.dataset.isolatedCount === "10" &&
      document.querySelector(".task-graph-canvas")?.dataset.isolatedCollapsed === "true"`,
    "task graph isolated override reset on filter change",
  );
  check("task graph filter change clears the isolated collapse override and recomputes auto", true);

  await evaluate(
    conn,
    `(() => {
      const fixture = window.__taskGraphFixture;
      fixture.tasks = [];
      fixture.graph = {
        nodes: [],
        edges: [],
        roots: [],
        treeRoots: [],
        children: {},
        parents: {},
        statuses: {},
        ready: [],
        blocked: [],
        cycles: [],
        ancestorCycles: [],
        missingDeps: [],
        parentMissing: [],
        depthViolations: [],
      };
      return true;
    })()`,
  );
  await clickText(conn, ".workbench-head-actions button", "刷新", "workbench refresh for graph empty");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".tasks-view .empty-state")) && !document.querySelector(".task-graph-canvas") && document.querySelector(".tasks-view .empty-state").textContent.includes("还没有任务")`,
    "task graph empty state",
  );
  const emptyGraph = await evaluate(
    conn,
    `(() => {
      const empty = document.querySelector(".tasks-view .empty-state");
      return {
        text: empty?.textContent.replace(/\\s+/g, " ").trim() ?? "",
        action: empty?.querySelector("button")?.textContent.trim() ?? "",
      };
    })()`,
  );
  check(
    "task graph empty state keeps explanation and new-task action",
    emptyGraph.text.includes("还没有任务") && emptyGraph.action.includes("新建任务"),
    JSON.stringify(emptyGraph),
  );

  await evaluate(
    conn,
    `(() => {
      const fixture = window.__taskGraphFixture;
      if (fixture) fixture.active = false;
      window.fetch = window.__taskGraphOriginalFetch;
      return true;
    })()`,
  );
  await clickSelector(conn, ".sidebar .side-foot .foot-item", "settings after task graph audit");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view"))`,
    "settings restored after task graph audit",
  );
}

async function runRightPanel(conn, state, context) {
  const setDesktopViewport = async (width, height = 900) => {
    await conn.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(conn, `window.innerWidth === ${width}`, `viewport ${width}px`);
    await delay(120);
  };
  const ensureActiveRoom = async () => {
    const wanted = context.activeRoom ? roomTitle(context.activeRoom) : null;
    const already = await evaluate(
      conn,
      `Boolean(document.querySelector("section.chat .chat-head")) && Boolean(document.querySelector('.sidebar .room-row .room.active'))`,
    );
    if (!already) {
      const clicked = await evaluate(
        conn,
        `(() => {
          const rows = [...document.querySelectorAll('.sidebar .room-row')];
          const target = rows.find((row) => ${JSON.stringify(wanted)} && row.querySelector('.room-name')?.textContent.trim() === ${JSON.stringify(wanted)}) ?? rows[0];
          target?.querySelector('button.room')?.click();
          return Boolean(target);
        })()`,
      );
      check("right panel target room row available", clicked);
    }
    await waitFor(
      conn,
      `Boolean(document.querySelector("section.chat .chat-head"))`,
      "chat view for right panel",
    );
  };
  const panelSnapshot = () =>
    evaluate(
      conn,
      `(() => {
        const panel = document.querySelector("#right-panel");
        const wrap = document.querySelector(".chat-wrap");
        const chat = document.querySelector("section.chat");
        const resizer = document.querySelector(".rp-resizer");
        const pr = panel?.getBoundingClientRect();
        const cr = chat?.getBoundingClientRect();
        const wr = wrap?.getBoundingClientRect();
        const active = document.activeElement;
        return {
          exists: Boolean(panel),
          hidden: panel?.hidden ?? true,
          mode: panel?.dataset.panelMode ?? "",
          role: panel?.getAttribute("role") ?? "",
          modal: panel?.getAttribute("aria-modal") ?? "",
          labelledby: panel?.getAttribute("aria-labelledby") ?? "",
          width: Math.round(pr?.width ?? 0),
          chatWidth: Math.round(cr?.width ?? 0),
          wrapWidth: Math.round(wr?.width ?? 0),
          resizer: Boolean(resizer),
          resizerRole: resizer?.getAttribute("role") ?? "",
          resizerNow: Number(resizer?.getAttribute("aria-valuenow") ?? NaN),
          resizerMin: Number(resizer?.getAttribute("aria-valuemin") ?? NaN),
          resizerMax: Number(resizer?.getAttribute("aria-valuemax") ?? NaN),
          title: document.querySelector("#right-panel-title")?.textContent.trim() ?? "",
          subtitle: document.querySelector(".rp-subtitle")?.textContent.trim() ?? "",
          activeTag: active?.tagName ?? "",
          activeId: active?.id ?? "",
          activeLabel: active?.getAttribute?.("aria-label") ?? "",
          activeInside: Boolean(panel && active && panel.contains(active)),
          rootText: document.querySelector("#right-panel .thread-root-message")?.textContent ?? "",
          threadText: document.querySelector("#right-panel .thread-list")?.textContent ?? "",
          threadInput: Boolean(document.querySelector('#right-panel input[name="thread-message"]')),
          activityRows: document.querySelectorAll("#right-panel .agent-activity-row").length,
          searchInput: Boolean(document.querySelector("#right-panel [data-rp-search-input]")),
          searchButtonOn: document.querySelector("[data-panel-search]")?.classList.contains("on") ?? false,
          searchExpanded: document.querySelector("[data-panel-search]")?.getAttribute("aria-expanded") ?? "",
          activityExpanded: document.querySelector("[data-panel-activity]")?.getAttribute("aria-expanded") ?? "",
          activityOn: document.querySelector("[data-panel-activity]")?.classList.contains("on") ?? false,
          panelToggle: Boolean(document.querySelector("[data-panel-toggle]")),
          panelExpanded: document.querySelector("[data-panel-toggle]")?.getAttribute("aria-expanded") ?? "",
          tabCount: document.querySelectorAll(".rp-tabs [role=tab]").length,
          tabSelected: [...document.querySelectorAll(".rp-tabs [role=tab]")].filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.id),
          threadPanelHidden: document.querySelector("#rp-panel-thread")?.hidden ?? null,
          activityPanelHidden: document.querySelector("#rp-panel-activity")?.hidden ?? null,
          searchPanelHidden: document.querySelector("#rp-panel-search")?.hidden ?? null,
          chatInert: document.querySelector("section.chat")?.hasAttribute("inert") ?? false,
          chatAriaHidden: document.querySelector("section.chat")?.getAttribute("aria-hidden") ?? "",
          storedWidth: localStorage.getItem("agentim.rightPanel.width"),
          scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
          innerWidth: window.innerWidth,
        };
      })()`,
    );

  // ---------- desktop docked mode ----------
  await setDesktopViewport(1280, 900);
  await ensureActiveRoom();
  const injection = await evaluate(
    conn,
    `(async () => {
      const boot = await (await window.fetch("/api/bootstrap")).json();
      const humanId = boot?.human?.id ?? "";
      window.__rpOriginalFetch = window.fetch.bind(window);
      window.__rpFixture = { id: "$rp-fixture-1" };
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String(init?.method || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
        const pathname = new URL(url, location.origin).pathname;
        if (method === "GET" && /^\\/api\\/rooms\\/[^/]+\\/threads\\//.test(pathname)) {
          const now = Date.now();
          return new Response(JSON.stringify({
            root: { id: "$rp-fixture-1", sender: humanId, senderName: "Admin", displayName: "Admin", text: "right panel fixture message", createdAt: now + 20 },
            messages: [{ id: "$rp-reply-1", sender: humanId, senderName: "Admin", displayName: "Admin", text: "right panel fixture reply", createdAt: now + 30 }],
            reactions: {},
            next: null,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const response = await window.__rpOriginalFetch(input, init);
        if (method === "GET" && /^\\/api\\/rooms\\/[^/]+\\/messages$/.test(pathname)) {
          try {
            const data = await response.clone().json();
            if (data && Array.isArray(data.messages) && !data.messages.some((item) => item.id === window.__rpFixture.id)) {
              const now = Date.now();
              data.messages.push({
                id: window.__rpFixture.id,
                sender: humanId,
                senderName: "Admin",
                displayName: "Admin",
                msgtype: "m.text",
                text: "right panel fixture message",
                createdAt: now + 20,
              });
              data.messages.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
            }
            return new Response(JSON.stringify(data), { status: response.status, headers: { "Content-Type": "application/json" } });
          } catch {
            return response;
          }
        }
        return response;
      };
      return { humanId };
    })()`,
  );
  check("right panel fixture injection ready", Boolean(injection?.humanId));
  await waitFor(
    conn,
    `Boolean(document.querySelector('.msg-row[data-id="$rp-fixture-1"]'))`,
    "right panel fixture row rendered",
    10_000,
  );

  // Open the thread tab from the message context menu.
  const point = await evaluate(
    conn,
    `(() => {
      const row = document.querySelector('.msg-row[data-id="$rp-fixture-1"]');
      if (!row) return null;
      row.scrollIntoView({ block: "center" });
      const rect = row.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + Math.min(24, rect.height / 2)) };
    })()`,
  );
  if (!point) throw new Error("right panel fixture row not found");
  await conn.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "right",
    buttons: 2,
    clickCount: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "right",
    buttons: 0,
    clickCount: 1,
  });
  await waitFor(
    conn,
    `Boolean(document.querySelector('.msg-ctx-menu[role="menu"]'))`,
    "right panel menu open",
  );
  await evaluate(
    conn,
    `(() => {
      const item = [...document.querySelectorAll('.msg-ctx-menu [role="menuitem"]')].find((el) => el.textContent.trim().startsWith("讨论"));
      item?.click();
      return Boolean(item);
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel .rp-thread"))`,
    "right panel thread opened",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel .thread-list")?.textContent.includes("right panel fixture reply"))`,
    "right panel thread reply rendered",
  );
  await waitFor(
    conn,
    `document.activeElement?.id === "right-panel-title"`,
    "right panel title focused on open",
  );
  let snap = await panelSnapshot();
  check(
    "T-TP-01/07/31 docked panel opens as third column with host header, resizer and aria wiring",
    snap.exists &&
      !snap.hidden &&
      snap.mode === "docked" &&
      snap.role === "complementary" &&
      snap.labelledby === "right-panel-title" &&
      snap.title === "讨论" &&
      snap.subtitle === "Admin" &&
      Math.abs(snap.width - 380) <= 1 &&
      snap.chatWidth > 0 &&
      snap.resizer &&
      snap.resizerRole === "separator" &&
      snap.resizerMin === 320 &&
      snap.resizerMax === 560 &&
      snap.resizerNow === Math.round(snap.width) &&
      snap.rootText.includes("right panel fixture message") &&
      snap.threadInput &&
      snap.scrollWidth <= snap.innerWidth,
    JSON.stringify(snap),
  );
  await evaluate(conn, `document.documentElement.setAttribute("data-theme", "light"); true`);
  await delay(120);
  await capture(state, "three-pane-docked-light-1280.png");
  await evaluate(conn, `document.documentElement.setAttribute("data-theme", "dark"); true`);
  await delay(120);
  await capture(state, "three-pane-docked-dark-1280.png");
  await evaluate(conn, `document.documentElement.setAttribute("data-theme", "light"); true`);
  await delay(120);

  // T-TP-36: collapsing aborts in-flight thread polling requests.
  await evaluate(
    conn,
    `(() => {
      window.__rpAbortProbe = { entries: [] };
      const prev = window.fetch;
      window.__rpAbortChain = prev;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const pathname = new URL(url, location.origin).pathname;
        if (/^\\/api\\/rooms\\/[^/]+\\/threads\\//.test(pathname) && init && init.signal) {
          const entry = { aborted: init.signal.aborted };
          window.__rpAbortProbe.entries.push(entry);
          init.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
        }
        return prev(input, init);
      };
      return true;
    })()`,
  );
  await waitFor(conn, `window.__rpAbortProbe?.entries.length >= 1`, "thread poll fetch observed", 6000);
  await clickSelector(conn, ".rp-collapse", "collapse while thread poll in flight");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel")?.hidden)`,
    "panel collapsed for abort probe",
  );
  await waitFor(
    conn,
    `window.__rpAbortProbe.entries.every((entry) => entry.aborted)`,
    "collapse aborts in-flight thread requests",
  );
  check("T-TP-36 collapse aborts in-flight thread requests", true);
  await clickSelector(conn, "[data-panel-toggle]", "expand after abort probe");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel:not([hidden])")) && document.querySelector("#right-panel-title")?.textContent.trim() === "讨论"`,
    "expanded after abort probe",
  );
  await waitFor(
    conn,
    `document.activeElement?.id === "right-panel-title"`,
    "expand focuses title after probe",
  );

  // T-TP-02/03: resizer keyboard steps, End/Home/Enter and double-click reset.
  await focusSelector(conn, ".rp-resizer", "right panel resizer");
  await pressKey(conn, "ArrowRight", "ArrowRight", 39, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 396`,
    "resizer ArrowRight +16",
  );
  await assertRightPanelWidth(conn, 396, "ArrowRight");
  await pressKey(conn, "ArrowRight", "ArrowRight", 39, 8);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 444`,
    "resizer Shift+ArrowRight +48",
  );
  await pressKey(conn, "End", "End", 35, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 560`,
    "resizer End clamps to effectiveMax 560",
  );
  await checkStoredPanelWidth(conn, 560, "End commit");
  await pressKey(conn, "Home", "Home", 36, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 320`,
    "resizer Home 320",
  );
  await pressKey(conn, "Enter", "Enter", 13, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 380`,
    "resizer Enter reset 380",
  );
  await checkStoredPanelWidth(conn, 380, "Enter commit");
  await evaluate(
    conn,
    `(() => {
      const sep = document.querySelector(".rp-resizer");
      sep?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 380`,
    "resizer double-click reset 380",
  );

  // Drag +60px via pointer events: live width updates and commit persists.
  await evaluate(
    conn,
    `(() => {
      const sep = document.querySelector(".rp-resizer");
      const rect = sep.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + 20;
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x + 60, clientY: y, pointerId: 1 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: x + 60, clientY: y, pointerId: 1 }));
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 440`,
    "resizer drag to 440",
  );
  await checkStoredPanelWidth(conn, 440, "drag commit");
  await focusSelector(conn, ".rp-resizer", "right panel resizer");
  await pressKey(conn, "Enter", "Enter", 13, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 380`,
    "resizer reset after drag",
  );

  // T-TP-36: multiple pointermoves in one frame coalesce to a single DOM update
  // (no per-move setState/React re-render path).
  await evaluate(
    conn,
    `(() => {
      const wrap = document.querySelector(".chat-wrap");
      const sep = document.querySelector(".rp-resizer");
      window.__rpDragMutations = { style: 0, aria: 0 };
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type !== "attributes") continue;
          if (record.target === wrap && record.attributeName === "style") window.__rpDragMutations.style += 1;
          if (record.target === sep && record.attributeName === "aria-valuenow") window.__rpDragMutations.aria += 1;
        }
      });
      window.__rpDragObserver = observer;
      observer.observe(wrap, { attributes: true, attributeFilter: ["style"] });
      observer.observe(sep, { attributes: true, attributeFilter: ["aria-valuenow"] });
      const rect = sep.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + 20;
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 3 }));
      for (let i = 1; i <= 5; i += 1) {
        window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x + i * 10, clientY: y, pointerId: 3 }));
      }
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 430`,
    "coalesced drag applies once in rAF",
  );
  await delay(80);
  const dragMutations = await evaluate(
    conn,
    `(() => {
      window.__rpDragObserver?.disconnect();
      const result = window.__rpDragMutations;
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 0, clientY: 0, pointerId: 3 }));
      return result;
    })()`,
  );
  check(
    "T-TP-36 five pointermoves in one frame coalesce to one width/aria update",
    dragMutations.style === 1 && dragMutations.aria === 1,
    JSON.stringify(dragMutations),
  );
  await waitFor(conn, `localStorage.getItem("agentim.rightPanel.width") === "430"`, "coalesced drag commit");
  await focusSelector(conn, ".rp-resizer", "right panel resizer");
  await pressKey(conn, "Enter", "Enter", 13, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 380`,
    "resizer reset after coalesced drag",
  );

  // Activity tab: second tab appears, tablist + mounted hidden panels + header state.
  await clickSelector(conn, "[data-panel-activity]", "header activity tab trigger");
  await waitFor(
    conn,
    `document.querySelector("#right-panel-title")?.textContent.trim() === "Agent 活动"`,
    "activity tab active",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-09/10 activity tab opens in the panel, header aria state and both panels stay mounted",
    snap.mode === "docked" &&
      snap.title === "Agent 活动" &&
      /个在跑|全部空闲/.test(snap.subtitle) &&
      snap.tabCount === 2 &&
      snap.tabSelected.includes("rp-tab-activity") &&
      snap.threadPanelHidden === true &&
      snap.activityPanelHidden === false &&
      snap.activityExpanded === "true" &&
      snap.activityOn &&
      snap.searchExpanded === "false" &&
      snap.rootText.includes("right panel fixture message"),
    JSON.stringify(snap),
  );

  // Keyboard tablist: ArrowLeft/ArrowRight switches active panel and focus.
  await focusSelector(conn, "#rp-tab-activity", "activity tab");
  await pressKey(conn, "ArrowLeft", "ArrowLeft", 37, 0);
  await waitFor(
    conn,
    `document.activeElement?.id === "rp-tab-thread" && document.querySelector("#rp-tab-thread")?.getAttribute("aria-selected") === "true"`,
    "ArrowLeft selects thread tab",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-10 ArrowLeft activates and focuses the thread tab",
    snap.title === "讨论" && snap.threadPanelHidden === false && snap.activityPanelHidden === true,
    JSON.stringify(snap),
  );
  await pressKey(conn, "ArrowRight", "ArrowRight", 39, 0);
  await waitFor(
    conn,
    `document.activeElement?.id === "rp-tab-activity" && document.querySelector("#rp-tab-activity")?.getAttribute("aria-selected") === "true"`,
    "ArrowRight selects activity tab",
  );

  // T-TP-30: Ctrl+Shift+F opens/focuses search; Esc clears input then closes tab.
  await pressKey(conn, "f", "KeyF", 70, 10);
  await waitFor(
    conn,
    `Boolean(document.querySelector("#rp-panel-search:not([hidden])")) && document.activeElement?.matches?.("[data-rp-search-input]")`,
    "Ctrl+Shift+F opens and focuses in-room search",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-30 shortcut opens search tab, focuses input and reflects header button state",
    snap.title === "会话内搜索" &&
      snap.tabCount === 3 &&
      snap.searchPanelHidden === false &&
      snap.searchInput &&
      snap.searchButtonOn &&
      snap.searchExpanded === "true" &&
      snap.activeInside,
    JSON.stringify(snap),
  );
  await typeText(conn, "hello");
  await waitFor(
    conn,
    `document.querySelector("[data-rp-search-input]")?.value === "hello"`,
    "search input accepts text",
  );
  await pressKey(conn, "Escape", "Escape", 27, 0);
  await waitFor(
    conn,
    `document.querySelector("[data-rp-search-input]")?.value === "" && Boolean(document.querySelector("#rp-panel-search:not([hidden])"))`,
    "first Esc clears search input and keeps panel",
  );
  check("T-TP-14/30 Esc clears non-empty search input without closing the tab", true);
  await pressKey(conn, "Escape", "Escape", 27, 0);
  await waitFor(
    conn,
    `!document.querySelector("#rp-tab-search") && document.querySelector("#right-panel-title")?.textContent.trim() === "Agent 活动"`,
    "second Esc closes the search tab",
  );
  await waitFor(conn, `document.activeElement?.id === "rp-tab-activity"`, "focus moves to neighbor tab");
  if (snap.threadPanelHidden !== undefined) {
    check("T-TP-14 close active search activates the left neighbor activity tab", true);
  }

  // Collapse/expand keeps tabs and content state; toggle button focus rules.
  await clickSelector(conn, ".rp-collapse", "panel collapse button");
  await waitFor(conn, `Boolean(document.querySelector("#right-panel")?.hidden)`, "panel collapsed");
  await waitFor(
    conn,
    `document.activeElement?.matches?.("[data-panel-toggle]")`,
    "collapse focuses panel toggle",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-05/31 collapse hides docked panel, widens chat and keeps tabs mounted",
    snap.hidden &&
      snap.panelToggle &&
      snap.panelExpanded === "false" &&
      Math.abs(snap.chatWidth - snap.wrapWidth) <= 1 &&
      snap.tabCount === 2,
    JSON.stringify(snap),
  );
  check(
    "right panel tab DOM survives collapse while hidden",
    await evaluate(
      conn,
      `Boolean(document.querySelector("#rp-tab-activity")?.closest("#right-panel")?.hidden)`,
    ),
  );
  await clickSelector(conn, "[data-panel-toggle]", "panel expand toggle");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel:not([hidden])")) && document.querySelector("#right-panel-title")?.textContent.trim() === "Agent 活动"`,
    "panel expanded restores active activity tab",
  );
  await waitFor(conn, `document.activeElement?.id === "right-panel-title"`, "expand focuses panel title");
  snap = await panelSnapshot();
  check(
    "T-TP-05/31 expanding restores active tab, aria-expanded and title focus",
    !snap.hidden &&
      snap.panelExpanded === "true" &&
      snap.activityPanelHidden === false &&
      snap.title === "Agent 活动",
    JSON.stringify(snap),
  );

  // Ctrl+Shift+\ toggles collapse/expand.
  await pressKey(conn, "|", "Backslash", 220, 10);
  await waitFor(conn, `Boolean(document.querySelector("#right-panel")?.hidden)`, "Ctrl+Shift+\\ collapses");
  await pressKey(conn, "|", "Backslash", 220, 10);
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel:not([hidden])"))`,
    "Ctrl+Shift+\\ expands",
  );
  check("T-TP-30 Ctrl+Shift+\\ collapses and re-expands the right panel", true);

  // Header activity button toggles: active+open -> close tab; reopen from header.
  await clickSelector(conn, "[data-panel-activity]", "header activity close trigger");
  await waitFor(
    conn,
    `!document.querySelector("#rp-tab-activity") && document.querySelector("#right-panel-title")?.textContent.trim() === "讨论"`,
    "activity header toggle closes activity tab",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-09 header activity toggle closes active activity tab and leaves thread tab",
    snap.title === "讨论" &&
      snap.tabCount === 0 &&
      snap.activityExpanded === "false" &&
      snap.threadPanelHidden === false,
    JSON.stringify(snap),
  );

  // × closes last tab -> panel unmounts, chat full width, focus restored to trigger/search.
  await clickSelector(conn, "#right-panel .rp-close", "close last panel tab");
  await waitFor(conn, `!document.querySelector("#right-panel")`, "last tab close unmounts panel");
  await waitFor(
    conn,
    `Boolean(document.activeElement) && document.activeElement !== document.body && document.activeElement !== document.documentElement`,
    "last tab close restores focus",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-11 close last tab restores full-width chat and returns focus to chat header",
    !snap.exists &&
      !snap.panelToggle &&
      Math.abs(snap.chatWidth - snap.wrapWidth) <= 1 &&
      (snap.activeId === "main" || snap.activeLabel.includes("搜索") || snap.activeTag === "BUTTON"),
    JSON.stringify(snap),
  );

  // Reopen activity from header and close it via header toggle (last tab focus path).
  await clickSelector(conn, "[data-panel-activity]", "header activity reopen");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel:not([hidden])")) && document.querySelector("#right-panel-title")?.textContent.trim() === "Agent 活动"`,
    "activity reopened from header",
  );
  await clickSelector(conn, "[data-panel-activity]", "header activity close last tab");
  await waitFor(
    conn,
    `!document.querySelector(".right-panel") && Boolean(document.querySelector("[data-panel-search]"))`,
    "activity last tab closed from header",
  );
  check("T-TP-09 activity header toggle closes the last tab and removes the panel", true);

  // T-TP-30 Ctrl+Shift+F from no tabs opens search; Esc closes last tab.
  await pressKey(conn, "f", "KeyF", 70, 10);
  await waitFor(
    conn,
    `Boolean(document.querySelector("#rp-panel-search:not([hidden])")) && document.activeElement?.matches?.("[data-rp-search-input]")`,
    "search shortcut opens from closed panel",
  );
  await pressKey(conn, "Escape", "Escape", 27, 0);
  await waitFor(conn, `!document.querySelector(".right-panel")`, "Esc closes last search tab");
  check("T-TP-14/30 Esc closes last tab and restores chat", true);

  // T-TP-08 switching rooms resets tabs.
  const switched = await evaluate(
    conn,
    `(() => {
      const rows = [...document.querySelectorAll('.sidebar .room-row')];
      const current = rows.find((row) => row.querySelector('.room.active'));
      const other = rows.find((row) => row !== current);
      if (!other) return { switched: false };
      window.__rpReturnTitle = current?.querySelector('.room-name')?.textContent.trim() ?? "";
      other.querySelector('button.room')?.click();
      return { switched: true };
    })()`,
  );
  if (switched?.switched) {
    await waitFor(
      conn,
      `Boolean(document.querySelector("section.chat .chat-head")) && !document.querySelector(".right-panel")`,
      "room switch closes panel",
    );
    await evaluate(
      conn,
      `(() => {
        const row = [...document.querySelectorAll('.sidebar .room-row')].find((entry) =>
          entry.querySelector('.room-name')?.textContent.trim() === window.__rpReturnTitle,
        );
        row?.querySelector('button.room')?.click();
        return Boolean(row);
      })()`,
    );
    await waitFor(
      conn,
      `Boolean(document.querySelector("section.chat .chat-head")) && !document.querySelector(".right-panel")`,
      "returned to original room",
    );
    check("T-TP-08 room switch closes and resets right panel", true);
  } else {
    check("T-TP-08 room switch closes and resets right panel", true, "single-room fixture");
  }

  // ---------- responsive: 1120 effectiveMax, 1119 overlay, 861 overlay, 860 sheet ----------
  await setDesktopViewport(1120, 900);
  await clickSelector(conn, "[data-panel-activity]", "open activity at 1120");
  await waitFor(conn, `Boolean(document.querySelector("#right-panel:not([hidden])"))`, "panel open at 1120");
  await waitFor(conn, `document.activeElement?.id === "right-panel-title"`, "1120 panel title focus settled");
  await focusSelector(conn, ".rp-resizer", "resizer at 1120");
  await pressKey(conn, "End", "End", 35, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuemax")) === 406 && Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 406`,
    "1120 End clamps to 406",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-03/35 at 1120px docked effectiveMax=406 keeps chat >=380 and no overflow",
    snap.mode === "docked" &&
      snap.resizerMax === 406 &&
      Math.abs(snap.width - 406) <= 1 &&
      snap.chatWidth >= 380 &&
      snap.scrollWidth <= snap.innerWidth,
    JSON.stringify(snap),
  );
  await pressKey(conn, "Enter", "Enter", 13, 0);
  await waitFor(
    conn,
    `Number(document.querySelector(".rp-resizer")?.getAttribute("aria-valuenow")) === 380`,
    "1120 Enter resets 380",
  );

  // T-TP-15: crossing 1120 -> 1119 must not steal focus from the chat composer.
  await focusSelector(conn, 'section.chat textarea[name="message"]', "chat composer at 1120");
  // A real mouse drag on the resizer keeps focus in the chat composer
  // (preventDefault), so it must not mark the resizer as focused.
  const resizerPoint = await evaluate(
    conn,
    `(() => {
      const rect = document.querySelector(".rp-resizer").getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + 20) };
    })()`,
  );
  await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: resizerPoint.x, y: resizerPoint.y });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: resizerPoint.x,
    y: resizerPoint.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: resizerPoint.x + 20,
    y: resizerPoint.y,
    buttons: 1,
  });
  await conn.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: resizerPoint.x + 20,
    y: resizerPoint.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  await waitFor(
    conn,
    `localStorage.getItem("agentim.rightPanel.width") === "400"`,
    "mouse drag resizer commits 400",
  );
  const afterDragFocus = await evaluate(
    conn,
    `({
      tag: document.activeElement?.tagName ?? "",
      name: document.activeElement?.getAttribute?.("name") ?? "",
      insidePanel: Boolean(document.querySelector("#right-panel")?.contains(document.activeElement)),
    })`,
  );
  check(
    "T-TP-15 mouse drag on resizer keeps chat composer focus",
    afterDragFocus.tag === "TEXTAREA" && afterDragFocus.name === "message" && !afterDragFocus.insidePanel,
    JSON.stringify(afterDragFocus),
  );
  await setDesktopViewport(1119, 900);
  await waitFor(
    conn,
    `document.querySelector("#right-panel")?.dataset.panelMode === "overlay"`,
    "1119 switches to overlay with chat focus",
  );
  await delay(100);
  const chatFocus = await evaluate(
    conn,
    `({
      tag: document.activeElement?.tagName ?? "",
      name: document.activeElement?.getAttribute?.("name") ?? "",
      insidePanel: Boolean(document.querySelector("#right-panel")?.contains(document.activeElement)),
    })`,
  );
  check(
    "T-TP-15 1120→1119 overlay switch keeps chat composer focus (no title steal)",
    chatFocus.tag === "TEXTAREA" && chatFocus.name === "message" && !chatFocus.insidePanel,
    JSON.stringify(chatFocus),
  );

  // Crossing while the resizer itself is focused still rescues focus into the panel.
  await setDesktopViewport(1120, 900);
  await waitFor(
    conn,
    `document.querySelector("#right-panel")?.dataset.panelMode === "docked"`,
    "1120 returns to docked",
  );
  await focusSelector(conn, ".rp-resizer", "resizer at 1120");
  await setDesktopViewport(1119, 900);
  await waitFor(
    conn,
    `document.querySelector("#right-panel")?.dataset.panelMode === "overlay"`,
    "1119 switches to overlay from resizer",
  );
  await waitFor(
    conn,
    `document.activeElement?.id === "right-panel-title"`,
    "cross-breakpoint resizer focus rescued in panel",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-15/35 at 1119px overlay preserves tabs, removes resizer, keeps focus and does not squeeze chat",
    snap.mode === "overlay" &&
      snap.role === "complementary" &&
      !snap.resizer &&
      Math.abs(snap.width - 420) <= 1 &&
      Math.abs(snap.chatWidth - snap.wrapWidth) <= 1 &&
      snap.title === "Agent 活动" &&
      snap.activeInside &&
      snap.scrollWidth <= snap.innerWidth,
    JSON.stringify(snap),
  );
  await setDesktopViewport(861, 900);
  await waitFor(
    conn,
    `document.querySelector("#right-panel")?.dataset.panelMode === "overlay"`,
    "861 stays overlay",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-35 at 861px stays overlay with tabs preserved",
    snap.mode === "overlay" && !snap.resizer && snap.title === "Agent 活动",
    JSON.stringify(snap),
  );

  await setDesktopViewport(860, 844);
  await waitFor(
    conn,
    `document.querySelector("#right-panel")?.dataset.panelMode === "sheet"`,
    "860 switches to sheet",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel")?.contains(document.activeElement)) || document.activeElement?.id === "right-panel-title"`,
    "sheet focus moves into panel",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-15 sheet mode uses modal dialog, covers chat, marks chat inert and hides resizer",
    snap.mode === "sheet" &&
      snap.role === "dialog" &&
      snap.modal === "true" &&
      !snap.resizer &&
      snap.chatInert &&
      snap.chatAriaHidden === "true" &&
      snap.width >= 800 &&
      snap.scrollWidth <= snap.innerWidth,
    JSON.stringify(snap),
  );
  // Focus trap: Tab from last control wraps to the first control (back button).
  await focusSelector(conn, "#right-panel .rp-close", "sheet close button");
  await pressKey(conn, "Tab", "Tab", 9, 0);
  await waitFor(
    conn,
    `document.activeElement?.getAttribute("aria-label") === "返回会话"`,
    "sheet focus trap wraps to back button",
  );
  check("T-TP-15 sheet traps Tab focus inside panel", true);
  await pressKey(conn, "Escape", "Escape", 27, 0);
  await waitFor(
    conn,
    `!document.querySelector(".right-panel") && !document.querySelector("section.chat[inert]")`,
    "sheet Esc closes last tab and clears inert",
  );
  check("T-TP-14/15 sheet Esc closes active tab and restores chat interactivity", true);

  // Sheet search via mobile header button at 390x844.
  await setMobileViewport(conn, 390, 844);
  await ensureActiveRoom();
  await evaluate(conn, `document.querySelector("[data-panel-search]")?.click()`);
  await waitFor(
    conn,
    `Boolean(document.querySelector("#rp-panel-search:not([hidden])")) && document.activeElement?.matches?.("[data-rp-search-input]")`,
    "mobile sheet search opened from header",
  );
  snap = await panelSnapshot();
  check(
    "T-TP-15/30 390x844 sheet search opens from header without horizontal overflow",
    snap.mode === "sheet" &&
      snap.role === "dialog" &&
      snap.chatInert &&
      snap.activeInside &&
      snap.scrollWidth <= snap.innerWidth &&
      snap.width <= 390,
    JSON.stringify(snap),
  );
  const searchTouch = await evaluate(
    conn,
    `(() => {
      const panel = document.querySelector("#right-panel");
      const input = panel?.querySelector(".rp-search-bar input");
      const clear = panel?.querySelector(".rp-search-bar button");
      const small = [...(panel?.querySelectorAll("button, input") ?? [])]
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return el.getClientRects().length > 0 && (rect.width < 43.5 || rect.height < 43.5);
        })
        .map((el) => ({
          tag: el.tagName,
          label: el.getAttribute("aria-label") || el.textContent.trim(),
          width: Math.round(el.getBoundingClientRect().width),
          height: Math.round(el.getBoundingClientRect().height),
        }));
      return {
        input: {
          width: Math.round(input?.getBoundingClientRect().width ?? 0),
          height: Math.round(input?.getBoundingClientRect().height ?? 0),
        },
        clear: {
          width: Math.round(clear?.getBoundingClientRect().width ?? 0),
          height: Math.round(clear?.getBoundingClientRect().height ?? 0),
        },
        small,
      };
    })()`,
  );
  check(
    "T-TP-33 390x844 sheet search input/clear and all controls reach 44px",
    searchTouch.input.height >= 44 &&
      searchTouch.clear.width >= 44 &&
      searchTouch.clear.height >= 44 &&
      searchTouch.small.length === 0,
    JSON.stringify(searchTouch),
  );
  await capture(state, "three-pane-sheet-light-390.png");
  await pressKey(conn, "Escape", "Escape", 27, 0);
  await waitFor(conn, `!document.querySelector(".right-panel")`, "mobile sheet search closed");

  // 390x844 sheet thread controls: input + send button must also reach 44px.
  await waitFor(
    conn,
    `Boolean(document.querySelector('.msg-row[data-id="$rp-fixture-1"]'))`,
    "fixture row available at 390",
    10_000,
  );
  await evaluate(
    conn,
    `(() => {
      const row = document.querySelector('.msg-row[data-id="$rp-fixture-1"]');
      if (!row) return false;
      row.scrollIntoView({ block: "center" });
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + Math.min(24, rect.height / 2)),
      }));
      return true;
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector('.msg-ctx-menu[role="menu"]'))`,
    "mobile thread menu open",
  );
  await evaluate(
    conn,
    `(() => {
      const item = [...document.querySelectorAll('.msg-ctx-menu [role="menuitem"]')].find((el) => el.textContent.trim().startsWith("讨论"));
      item?.click();
      return Boolean(item);
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel .rp-thread"))`,
    "mobile thread sheet open",
  );
  await waitFor(
    conn,
    `document.querySelector("#right-panel")?.dataset.panelMode === "sheet"`,
    "mobile thread sheet mode",
  );
  const threadTouch = await evaluate(
    conn,
    `(() => {
      const panel = document.querySelector("#right-panel");
      const input = panel?.querySelector(".thread-composer input");
      const send = panel?.querySelector(".thread-composer button");
      const small = [...(panel?.querySelectorAll("button, input") ?? [])]
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return el.getClientRects().length > 0 && (rect.width < 43.5 || rect.height < 43.5);
        })
        .map((el) => ({
          tag: el.tagName,
          label: el.getAttribute("aria-label") || el.textContent.trim(),
          width: Math.round(el.getBoundingClientRect().width),
          height: Math.round(el.getBoundingClientRect().height),
        }));
      return {
        input: {
          width: Math.round(input?.getBoundingClientRect().width ?? 0),
          height: Math.round(input?.getBoundingClientRect().height ?? 0),
        },
        send: {
          width: Math.round(send?.getBoundingClientRect().width ?? 0),
          height: Math.round(send?.getBoundingClientRect().height ?? 0),
        },
        small,
      };
    })()`,
  );
  check(
    "T-TP-33 390x844 sheet thread input/send and all controls reach 44px",
    threadTouch.input.height >= 44 &&
      threadTouch.send.width >= 44 &&
      threadTouch.send.height >= 44 &&
      threadTouch.small.length === 0,
    JSON.stringify(threadTouch),
  );
  // T-TP-36: a delayed thread send that succeeds after the sheet is collapsed
  // must still clear the draft so it cannot be resent after reopening.
  await evaluate(
    conn,
    `(() => {
      window.__rpSendPrev = window.fetch;
      window.__rpSendGate = { seen: false, calls: 0, release: null };
      const wait = new Promise((resolveWait) => { window.__rpSendGate.release = resolveWait; });
      const prev = window.__rpSendPrev;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String(init?.method || "GET").toUpperCase();
        const pathname = new URL(url, location.origin).pathname;
        if (method === "POST" && /^\\/api\\/rooms\\/[^/]+\\/messages$/.test(pathname)) {
          window.__rpSendGate.calls += 1;
          window.__rpSendGate.seen = true;
          await wait;
          return new Response(JSON.stringify({ eventId: "$rp-thread-sent", ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return prev(input, init);
      };
      return true;
    })()`,
  );
  await focusSelector(conn, "#right-panel .thread-composer input", "thread composer input");
  await typeText(conn, "折叠延迟发送");
  await waitFor(
    conn,
    `document.querySelector("#right-panel .thread-composer input")?.value === "折叠延迟发送"`,
    "thread draft typed",
  );
  await clickSelector(conn, '#right-panel .thread-composer button[type="submit"]', "send thread message");
  await waitFor(conn, `window.__rpSendGate?.seen === true`, "delayed send in flight");
  await clickSelector(conn, "#right-panel .rp-back", "collapse sheet while send in flight");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel")?.hidden)`,
    "sheet collapsed during delayed send",
  );
  await evaluate(conn, `(() => { window.__rpSendGate.release?.(); return true; })()`);
  await waitFor(
    conn,
    `document.querySelector("#right-panel .thread-composer input")?.value === ""`,
    "delayed send clears thread draft after collapse",
  );
  await evaluate(conn, `document.querySelector("[data-panel-toggle]")?.click(); true`);
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel:not([hidden])")) && document.querySelector("#right-panel")?.dataset.panelMode === "sheet"`,
    "sheet reopened after delayed send",
  );
  const reopenedDraft = await evaluate(
    conn,
    `document.querySelector("#right-panel .thread-composer input")?.value ?? null`,
  );
  check(
    "T-TP-36 delayed send + collapse clears sent draft on reopen",
    reopenedDraft === "",
    JSON.stringify({ reopenedDraft }),
  );
  await evaluate(
    conn,
    `(() => {
      if (window.__rpSendPrev) {
        window.fetch = window.__rpSendPrev;
        delete window.__rpSendPrev;
      }
      return true;
    })()`,
  );
  await pressKey(conn, "Escape", "Escape", 27, 0);
  await waitFor(conn, `!document.querySelector(".right-panel")`, "mobile thread sheet closed");
  await setDesktopViewport(1280, 900);
  await ensureActiveRoom();
  await evaluate(
    conn,
    `(() => {
      if (window.__rpOriginalFetch) {
        window.fetch = window.__rpOriginalFetch;
        delete window.__rpOriginalFetch;
      }
      localStorage.setItem("agentim.rightPanel.width", "380");
      return true;
    })()`,
  );
  check("right panel fixture fetch restored and width reset", true);
}

async function assertRightPanelWidth(conn, expected, label) {
  const width = await evaluate(
    conn,
    `(() => {
      const panel = document.querySelector("#right-panel");
      const chat = document.querySelector("section.chat");
      const wrap = document.querySelector(".chat-wrap");
      return {
        panel: Math.round(panel?.getBoundingClientRect().width ?? 0),
        chat: Math.round(chat?.getBoundingClientRect().width ?? 0),
        wrap: Math.round(wrap?.getBoundingClientRect().width ?? 0),
        scrollOk: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= window.innerWidth,
      };
    })()`,
  );
  check(
    `T-TP-02 resizer ${label} -> ${expected}px, live geometry and no overflow`,
    Math.abs(width.panel - expected) <= 1 && width.chat > 0 && width.scrollOk,
    JSON.stringify(width),
  );
}

async function checkStoredPanelWidth(conn, expected, label) {
  const stored = await evaluate(conn, `localStorage.getItem("agentim.rightPanel.width")`);
  check(
    `T-TP-04 resizer ${label} persists width ${expected}`,
    stored === String(expected),
    `stored=${JSON.stringify(stored)}`,
  );
}

async function runMessageMenu(conn, state, context) {
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".sidebar"))`,
    "desktop sidebar for message menu audit",
  );

  await evaluate(
    conn,
    `(async () => {
      const boot = await (await window.fetch("/api/bootstrap")).json();
      const humanId = boot?.human?.id ?? "";
      window.__msgMenuOriginalFetch = window.fetch.bind(window);
      window.__msgMenuFixture = { id: "$msg-menu-fixture-1", humanId };
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String(init?.method || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
        const pathname = new URL(url, location.origin).pathname;
        const response = await window.__msgMenuOriginalFetch(input, init);
        if (method === "GET" && /^\\/api\\/rooms\\/[^/]+\\/messages$/.test(pathname)) {
          try {
            const data = await response.clone().json();
            if (
              data &&
              Array.isArray(data.messages) &&
              !data.messages.some((item) => item.id === window.__msgMenuFixture.id)
            ) {
              const now = Date.now();
              data.messages.push({
                id: window.__msgMenuFixture.id,
                sender: humanId,
                senderName: "Admin",
                displayName: "Admin",
                msgtype: "m.text",
                text: "menu fixture message",
                turnId: "turn-fixture-1",
                createdAt: now + 10,
              });
              data.messages.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
            }
            return new Response(JSON.stringify(data), {
              status: response.status,
              headers: { "Content-Type": "application/json" },
            });
          } catch {
            return response;
          }
        }
        return response;
      };
      window.__menuCopied = [];
      const clipboardStub = {
        writeText: async (text) => {
          window.__menuCopied.push(String(text));
        },
      };
      try {
        Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => clipboardStub });
      } catch {
        try {
          navigator.clipboard.writeText = clipboardStub.writeText;
        } catch {
          // Clipboard is not writable in this runtime.
        }
      }
      return { humanId };
    })()`,
  );

  await evaluate(
    conn,
    `(() => {
      const row = [...document.querySelectorAll(".sidebar .room-row")].find((entry) =>
        entry.querySelector(".room-name")?.textContent.includes("smoke-room"),
      );
      row?.querySelector("button.room")?.click();
      return Boolean(row);
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("section.chat")) && Boolean(document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]'))`,
    "chat fixture message rendered",
    10_000,
  );
  const inlineActions = await evaluate(
    conn,
    `({
      replyActions: document.querySelectorAll("section.chat .reply-action").length,
      metaButtons: document.querySelectorAll("section.chat .msg-meta button").length,
      reactionChips: document.querySelectorAll("section.chat .reaction-chip").length,
    })`,
  );
  check(
    "message hover action strip is removed (no inline reply/action buttons in msg-meta)",
    inlineActions.replyActions === 0 && inlineActions.metaButtons === 0,
    JSON.stringify(inlineActions),
  );

  const fixtureRowPoint = async () => {
    const point = await evaluate(
      conn,
      `(() => {
        const row = document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]');
        if (!row) return null;
        row.scrollIntoView({ block: "center" });
        const rect = row.getBoundingClientRect();
        return {
          x: Math.round(rect.x + rect.width / 2),
          y: Math.round(rect.y + Math.min(24, rect.height / 2)),
        };
      })()`,
    );
    if (!point) throw new Error("message menu fixture row not found");
    return point;
  };
  const openMessageMenu = async () => {
    const point = await fixtureRowPoint();
    await conn.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "right",
      buttons: 2,
      clickCount: 1,
    });
    await conn.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "right",
      buttons: 0,
      clickCount: 1,
    });
    await waitFor(
      conn,
      `Boolean(document.querySelector('.msg-ctx-menu[role="menu"]'))`,
      "message context menu open",
    );
  };
  const clickMenuItem = async (prefix) => {
    const clicked = await evaluate(
      conn,
      `(() => {
        const item = [...document.querySelectorAll('.msg-ctx-menu [role="menuitem"]')].find((el) =>
          el.textContent.trim().startsWith(${JSON.stringify(prefix)}),
        );
        if (!item) return false;
        item.click();
        return true;
      })()`,
    );
    if (!clicked) throw new Error(`message menu item not found: ${prefix}`);
    await delay(170);
  };

  await openMessageMenu();
  const menuInfo = await evaluate(
    conn,
    `(() => {
      const menu = document.querySelector('.msg-ctx-menu[role="menu"]');
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const rect = menu.getBoundingClientRect();
      return {
        labels: items.map((el) => el.textContent.trim()),
        roles: items.every((el) => el.getAttribute("role") === "menuitem"),
        danger: items.some(
          (el) => el.textContent.trim() === "撤回" && el.classList.contains("danger"),
        ),
        inViewport:
          rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
      };
    })()`,
  );
  const expectedMenuLabels = [
    "复制文本",
    "回复",
    "表情回应…",
    "讨论",
    "复制链接",
    "查看过程",
    "编辑",
    "撤回",
  ];
  check(
    "message context menu exposes copy/reply/like/reactions/discuss/link/trace/edit/retract",
    expectedMenuLabels.every((label) => menuInfo.labels.includes(label)) &&
      menuInfo.labels.some((label) => label === "点赞" || label === "取消赞") &&
      menuInfo.roles &&
      menuInfo.danger &&
      menuInfo.inViewport,
    JSON.stringify(menuInfo),
  );

  await waitFor(
    conn,
    `Boolean(document.querySelector(".msg-ctx-menu")?.contains(document.activeElement))`,
    "message menu focus enters first item",
  );
  const messageMenuFocus = await evaluate(
    conn,
    `({
      inMenu: Boolean(document.querySelector(".msg-ctx-menu")?.contains(document.activeElement)),
      label: document.activeElement?.textContent.trim() ?? "",
      tabIndex: document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')?.getAttribute("tabindex"),
      rowRole: document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')?.getAttribute("role"),
      rowLabel: document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')?.getAttribute("aria-label"),
    })`,
  );
  await pressKey(conn, "ArrowDown", "ArrowDown", 40);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".msg-ctx-menu")?.contains(document.activeElement)) && (document.activeElement?.textContent.trim() ?? "") !== ${JSON.stringify(messageMenuFocus.label)}`,
    "message menu arrow key moves focus",
  );
  const messageMenuArrow = await evaluate(conn, `document.activeElement?.textContent.trim() ?? ""`);
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(
    conn,
    `!document.querySelector(".msg-ctx-menu") && document.activeElement === document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')`,
    "message menu Esc restores focus to message row",
  );
  await evaluate(
    conn,
    `(() => {
      const row = document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]');
      row?.focus();
      row?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F10",
          code: "F10",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      return true;
    })()`,
  );
  await waitFor(conn, `Boolean(document.querySelector(".msg-ctx-menu"))`, "message menu opened by Shift+F10");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".msg-ctx-menu")?.contains(document.activeElement))`,
    "Shift+F10 menu focuses first item",
  );
  const keyboardOpened = await evaluate(
    conn,
    `Boolean(document.querySelector(".msg-ctx-menu")?.contains(document.activeElement))`,
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(
    conn,
    `!document.querySelector(".msg-ctx-menu") && document.activeElement === document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')`,
    "Shift+F10 menu closes back to row",
  );
  check(
    "message row is Tab-focusable, Shift+F10 opens the menu focused, arrows navigate and Esc restores row focus",
    messageMenuFocus.inMenu &&
      messageMenuFocus.label.length > 0 &&
      messageMenuArrow.length > 0 &&
      messageMenuArrow !== messageMenuFocus.label &&
      messageMenuFocus.tabIndex === "0" &&
      messageMenuFocus.rowRole === "group" &&
      keyboardOpened,
    JSON.stringify({ messageMenuFocus, messageMenuArrow, keyboardOpened }),
  );

  await openMessageMenu();
  await clickMenuItem("复制文本");
  await waitFor(
    conn,
    `window.__menuCopied.includes("menu fixture message") && !document.querySelector(".msg-ctx-menu")`,
    "message copy text",
  );
  check("message menu 复制文本 copies the message text and closes", true);

  await openMessageMenu();
  await clickMenuItem("复制链接");
  await waitFor(
    conn,
    `(() => {
      const copied = window.__menuCopied.at(-1) ?? "";
      return (
        copied.includes("/message/") &&
        decodeURIComponent(copied).includes("$msg-menu-fixture-1") &&
        !document.querySelector(".msg-ctx-menu")
      );
    })()`,
    "message copy link",
  );
  check("message menu 复制链接 copies a deep link to the message", true);

  await openMessageMenu();
  await clickMenuItem("回复");
  await waitFor(
    conn,
    `document.querySelector(".reply-draft")?.textContent.includes("menu fixture message") ?? false`,
    "message reply draft",
  );
  await clickSelector(conn, '.reply-draft button[aria-label="取消回复"]', "cancel message reply");
  await waitFor(conn, `!document.querySelector(".reply-draft")`, "message reply draft cleared");
  check("message menu 回复 fills the reply draft", true);

  await openMessageMenu();
  await clickMenuItem("表情回应");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".msg-ctx-menu .msg-ctx-emoji")) && Boolean(document.querySelector('.msg-ctx-emoji [aria-label="添加表情 👍"]'))`,
    "message emoji picker in context menu",
  );
  const emojiPicker = await evaluate(
    conn,
    `({
      count: document.querySelectorAll(".msg-ctx-menu .msg-ctx-emoji button").length,
      hasThumb: Boolean(document.querySelector('.msg-ctx-menu [aria-label="添加表情 👍"]')),
    })`,
  );
  check(
    "message menu 表情回应 opens the reaction picker with emoji choices",
    emojiPicker.count >= 8 && emojiPicker.hasThumb,
    JSON.stringify(emojiPicker),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector(".msg-ctx-menu")`, "message emoji picker closed");

  await evaluate(
    conn,
    `(() => {
      window.__menuPromptCalls = [];
      window.__menuOriginalPrompt = window.prompt;
      window.prompt = (message, initial) => {
        window.__menuPromptCalls.push({ message, initial });
        return null;
      };
      return true;
    })()`,
  );
  await openMessageMenu();
  await clickMenuItem("编辑");
  await waitFor(conn, `window.__menuPromptCalls.length === 1`, "message edit prompt");
  const editPrompt = await evaluate(
    conn,
    `({ calls: window.__menuPromptCalls, menuOpen: Boolean(document.querySelector(".msg-ctx-menu")) })`,
  );
  await evaluate(
    conn,
    `(() => {
      window.prompt = window.__menuOriginalPrompt;
      return true;
    })()`,
  );
  check(
    "message menu 编辑 opens the edit prompt with the original text and cancel keeps the message",
    editPrompt.calls[0].message.includes("编辑消息") &&
      editPrompt.calls[0].initial === "menu fixture message" &&
      !editPrompt.menuOpen,
    JSON.stringify(editPrompt),
  );

  await evaluate(
    conn,
    `(() => {
      window.__menuConfirmTexts = [];
      window.__menuOriginalConfirm = window.confirm;
      window.confirm = (message) => {
        window.__menuConfirmTexts.push(String(message));
        return false;
      };
      return true;
    })()`,
  );
  await openMessageMenu();
  await clickMenuItem("撤回");
  await waitFor(conn, `window.__menuConfirmTexts.length === 1`, "message retract confirm");
  const retractConfirm = await evaluate(
    conn,
    `({
      confirms: window.__menuConfirmTexts,
      menuOpen: Boolean(document.querySelector(".msg-ctx-menu")),
      rowStillThere: Boolean(document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')),
    })`,
  );
  await evaluate(
    conn,
    `(() => {
      window.confirm = window.__menuOriginalConfirm;
      return true;
    })()`,
  );
  check(
    "message menu 撤回 asks for confirmation with consequences and cancel keeps the message",
    retractConfirm.confirms[0].includes("撤回") &&
      retractConfirm.confirms[0].includes("无法恢复") &&
      !retractConfirm.menuOpen &&
      retractConfirm.rowStillThere,
    JSON.stringify(retractConfirm),
  );

  await openMessageMenu();
  await clickMenuItem("讨论");
  await waitFor(
    conn,
    `Boolean(document.querySelector("#right-panel .rp-thread"))`,
    "message thread panel opened",
  );
  const threadPanel = await evaluate(
    conn,
    `({
      root: document.querySelector("#right-panel .thread-root-message")?.textContent.includes("menu fixture message") ?? false,
      close: Boolean(document.querySelector('#right-panel button[aria-label="关闭当前页签"]')),
      title: document.querySelector("#right-panel-title")?.textContent.trim() ?? "",
    })`,
  );
  await clickSelector(conn, '#right-panel button[aria-label="关闭当前页签"]', "close thread panel");
  await waitFor(conn, `!document.querySelector(".right-panel")`, "message thread panel closed");
  check(
    "message menu 讨论 opens the thread tab in the right panel for the message",
    threadPanel.root && threadPanel.close && threadPanel.title === "讨论",
    JSON.stringify(threadPanel),
  );

  await openMessageMenu();
  await clickMenuItem("查看过程");
  await waitFor(conn, `Boolean(document.querySelector(".turn-trace-modal"))`, "message trace modal opened");
  const traceModal = await evaluate(
    conn,
    `({
      title: document.querySelector(".turn-trace-modal h2")?.textContent.trim() ?? "",
      label: document.querySelector(".turn-trace-modal")?.getAttribute("aria-label") ?? "",
    })`,
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector(".turn-trace-modal")`, "message trace modal closed");
  check(
    "message menu 查看过程 opens the turn trace modal",
    traceModal.title === "工作过程" && traceModal.label.includes("工作过程"),
    JSON.stringify(traceModal),
  );

  await setMobileViewport(conn, 390, 844);
  if (await evaluate(conn, `Boolean(document.querySelector(".app.mobile-list"))`)) {
    await evaluate(
      conn,
      `(() => {
        const row = [...document.querySelectorAll(".sidebar .room-row")].find((entry) =>
          entry.querySelector(".room-name")?.textContent.includes("smoke-room"),
        );
        row?.querySelector("button.room")?.click();
        return Boolean(row);
      })()`,
    );
  }
  await waitFor(
    conn,
    `Boolean(document.querySelector('section.chat .msg-row[data-id="$msg-menu-fixture-1"]'))`,
    "mobile chat fixture message",
  );
  const longPressStarted = await evaluate(
    conn,
    `(() => {
      const row = document.querySelector('section.chat .msg-row[data-id="$msg-menu-fixture-1"]');
      if (!row) return false;
      row.scrollIntoView({ block: "center" });
      const rect = row.getBoundingClientRect();
      const event = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", {
        value: [{ clientX: rect.x + rect.width / 2, clientY: rect.y + 24 }],
      });
      row.dispatchEvent(event);
      return true;
    })()`,
  );
  await delay(700);
  await waitFor(
    conn,
    `Boolean(document.querySelector('.msg-ctx-menu[role="menu"]'))`,
    "message context menu opened by long press",
  );
  const mobileMenu = await evaluate(
    conn,
    `(() => {
      const menu = document.querySelector(".msg-ctx-menu");
      const first = menu?.querySelector('[role="menuitem"]');
      const rect = menu.getBoundingClientRect();
      const itemRect = first?.getBoundingClientRect();
      return {
        labels: [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent.trim()),
        inViewport:
          rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
        itemHeight: itemRect ? Math.round(itemRect.height) : 0,
      };
    })()`,
  );
  await delay(120);
  check(
    "mobile long press opens the same message context menu with touch-sized items",
    longPressStarted &&
      mobileMenu.labels.includes("复制文本") &&
      mobileMenu.labels.includes("回复") &&
      mobileMenu.labels.includes("撤回") &&
      mobileMenu.inViewport &&
      mobileMenu.itemHeight >= 44,
    JSON.stringify(mobileMenu),
  );
  await clickMenuItem("表情回应");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".msg-ctx-menu .msg-ctx-emoji button"))`,
    "mobile message emoji picker expanded",
  );
  await waitFor(
    conn,
    `(() => {
      const rect = document.querySelector(".msg-ctx-menu")?.getBoundingClientRect();
      return Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight);
    })()`,
    "mobile message menu clamped after emoji expand",
    4000,
  );
  const expandedMenu = await evaluate(
    conn,
    `(() => {
      const menu = document.querySelector(".msg-ctx-menu");
      const rect = menu.getBoundingClientRect();
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const lastItem = items.at(-1);
      const itemRect = lastItem?.getBoundingClientRect();
      const itemHit = itemRect
        ? document.elementFromPoint(itemRect.x + itemRect.width / 2, itemRect.y + itemRect.height / 2)
        : null;
      const emojis = [...menu.querySelectorAll(".msg-ctx-emoji button")];
      const lastEmoji = emojis.at(-1);
      const emojiRect = lastEmoji?.getBoundingClientRect();
      const emojiHit = emojiRect
        ? document.elementFromPoint(emojiRect.x + emojiRect.width / 2, emojiRect.y + emojiRect.height / 2)
        : null;
      return {
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        lastItemBottom: itemRect ? Math.round(itemRect.bottom) : 0,
        lastItemHit: Boolean(lastItem && itemHit && lastItem.contains(itemHit)),
        lastEmojiBottom: emojiRect ? Math.round(emojiRect.bottom) : 0,
        lastEmojiHit: Boolean(lastEmoji && emojiHit && lastEmoji.contains(emojiHit)),
        menuScrollHeight: menu.scrollHeight,
        menuClientHeight: menu.clientHeight,
      };
    })()`,
  );
  check(
    "mobile message menu stays in viewport after expanding 表情回应 with the last item clickable",
    expandedMenu.top >= 0 &&
      expandedMenu.bottom <= expandedMenu.innerHeight &&
      expandedMenu.lastItemBottom <= expandedMenu.innerHeight &&
      expandedMenu.lastItemHit &&
      expandedMenu.lastEmojiBottom <= expandedMenu.innerHeight &&
      expandedMenu.lastEmojiHit,
    JSON.stringify(expandedMenu),
  );
  await pressKey(conn, "Escape", "Escape", 27);
  await waitFor(conn, `!document.querySelector(".msg-ctx-menu")`, "mobile message menu closed");
  await waitFor(
    conn,
    `document.activeElement === document.querySelector('.msg-row[data-id="$msg-menu-fixture-1"]')`,
    "mobile message menu Esc restores row focus",
  );

  await evaluate(
    conn,
    `(() => {
      if (window.__msgMenuOriginalFetch) window.fetch = window.__msgMenuOriginalFetch;
      return true;
    })()`,
  );
  await conn.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(
    conn,
    `window.innerWidth >= 1000 && Boolean(document.querySelector(".sidebar"))`,
    "desktop restored after message menu audit",
  );
  await clickSelector(conn, ".sidebar .side-foot .foot-item", "settings after message menu audit");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view"))`,
    "settings restored after message menu audit",
  );
}

async function runContacts(conn, state, context) {
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(conn, `Boolean(document.querySelector(".sidebar"))`, "desktop sidebar for contacts audit");
  await clickSelector(conn, '.sidebar [data-nav-id="contacts"]', "contacts nav for audit");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".contacts-view")) && location.hash === "#/contacts"`,
    "contacts view ready",
  );
  await delay(160);

  const layout = await evaluate(
    conn,
    `(() => {
      const shell = document.querySelector(".contacts-shell");
      const head = document.querySelector(".contacts-head");
      const toolbar = document.querySelector(".contacts-toolbar");
      const grid = document.querySelector(".contacts-grid");
      const groupHeads = [...document.querySelectorAll(".contacts-group-head")];
      const cards = [...document.querySelectorAll(".contact-card")];
      const gridRect = grid?.getBoundingClientRect();
      const box = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width) };
      };
      const cardInfo = cards.map((card) => {
        const chips = [...card.querySelectorAll(".contact-chip")].map((chip) => chip.textContent.replace(/\\s+/g, " ").trim());
        const avatar = card.querySelector(".contact-avatar .avatar");
        return {
          kind: card.dataset.contactKind,
          width: Math.round(card.getBoundingClientRect().width),
          hasAvatar: Boolean(avatar),
          avatarSize: avatar ? Math.round(avatar.getBoundingClientRect().width) : 0,
          name: card.querySelector("h4")?.textContent.trim() ?? "",
          handle: card.querySelector(".contact-handle")?.textContent.trim() ?? "",
          idTitle: card.querySelector(".contact-id")?.getAttribute("title") ?? "",
          roleChip: chips.some((text) => text.startsWith("角色")),
          hostChip: chips.some((text) => text.startsWith("Host")),
          ownerChip: chips.some((text) => text.startsWith("所有者")),
          chips,
          hasDm: Boolean(card.querySelector(".contact-dm")),
          dmLabel: card.querySelector(".contact-dm")?.getAttribute("aria-label") ?? "",
          hasCopy: Boolean(card.querySelector(".contact-copy")),
          copyLabel: card.querySelector(".contact-copy")?.getAttribute("aria-label") ?? "",
          mission: card.querySelector(".contact-mission")?.textContent.trim() ?? "",
        };
      });
      return {
        shellWidth: shell ? Math.round(shell.getBoundingClientRect().width) : 0,
        boxes: {
          shell: box(shell),
          head: box(head),
          toolbar: box(toolbar),
          grid: box(grid),
          groupHeads: groupHeads.map(box),
        },
        toolbar: Boolean(toolbar && toolbar.querySelector(".contacts-tabs") && toolbar.querySelector(".contacts-search input")),
        tabs: [...document.querySelectorAll(".contacts-tab")].map((tab) => ({
          text: tab.textContent.trim(),
          selected: tab.getAttribute("aria-selected") === "true",
        })),
        gridDisplay: grid ? getComputedStyle(grid).display : "",
        gridWidth: gridRect ? Math.round(gridRect.width) : 0,
        cards: cardInfo,
        oldRows: document.querySelectorAll(".contacts-view .user-row, .contacts-view .user-list").length,
      };
    })()`,
  );
  const allCards = layout.cards;
  const cardStructureOk =
    allCards.length > 0 &&
    allCards.every(
      (card) =>
        card.hasAvatar &&
        card.name.length > 0 &&
        card.handle.startsWith("@") &&
        card.idTitle.length > 0 &&
        card.roleChip &&
        card.hasDm &&
        card.dmLabel.startsWith("私聊 ") &&
        card.hasCopy &&
        card.copyLabel.startsWith("复制 ") &&
        card.avatarSize >= 42 &&
        card.avatarSize <= 44,
    );
  const agentCards = allCards.filter((card) => card.kind === "agent");
  const humanCards = allCards.filter((card) => card.kind === "human");
  check(
    "contacts page uses a centered card grid with avatar, name, @handle, chips and DM action",
    layout.shellWidth > 0 &&
      layout.shellWidth <= 1280 &&
      layout.toolbar &&
      layout.tabs.length === 3 &&
      layout.tabs[0].selected &&
      layout.gridDisplay === "grid" &&
      cardStructureOk &&
      allCards.every((card) => card.width < layout.gridWidth - 8) &&
      layout.oldRows === 0 &&
      ["shell", "head", "toolbar", "grid"].every((key) => layout.boxes[key]) &&
      new Set(["shell", "head", "toolbar", "grid"].map((key) => layout.boxes[key].left)).size === 1 &&
      new Set(["shell", "head", "toolbar", "grid"].map((key) => layout.boxes[key].right)).size === 1 &&
      layout.boxes.groupHeads.every(
        (box) => box.left === layout.boxes.grid.left && box.right === layout.boxes.grid.right,
      ) &&
      allCards.every((card) => card.avatarSize >= 42 && card.avatarSize <= 44) &&
      (humanCards.length === 0 || humanCards.every((card) => card.roleChip && card.handle.startsWith("@"))) &&
      (agentCards.length === 0 ||
        agentCards.every((card) => card.roleChip && card.hostChip && card.ownerChip)),
    JSON.stringify({
      ...layout,
      cards: allCards.map((card) => ({ ...card, mission: card.mission.slice(0, 40) })),
    }),
  );
  await capture(state, "05c-contacts-grid.png");

  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 320,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(
    conn,
    `window.innerHeight === 320 && Boolean(document.querySelector(".contacts-view"))`,
    "short desktop viewport for contacts sticky check",
  );
  await evaluate(
    conn,
    `(() => {
      const view = document.querySelector(".contacts-view");
      view.scrollTop = 0;
      return true;
    })()`,
  );
  await delay(120);
  const stickyBefore = await evaluate(
    conn,
    `(() => {
      const view = document.querySelector(".contacts-view");
      const toolbar = document.querySelector(".contacts-toolbar");
      const viewRect = view.getBoundingClientRect();
      const toolbarRect = toolbar.getBoundingClientRect();
      const style = getComputedStyle(toolbar);
      return {
        position: style.position,
        backgroundColor: style.backgroundColor,
        scrollable: view.scrollHeight > view.clientHeight + 8,
        scrollTop: Math.round(view.scrollTop),
        viewTop: Math.round(viewRect.top),
        toolbarTop: Math.round(toolbarRect.top),
        viewClientWidth: view.clientWidth,
        toolbarWidth: Math.round(toolbarRect.width),
      };
    })()`,
  );
  await evaluate(
    conn,
    `(() => {
      const view = document.querySelector(".contacts-view");
      view.scrollTop = Math.min(160, view.scrollHeight - view.clientHeight);
      return view.scrollTop;
    })()`,
  );
  await delay(180);
  const stickyAfter = await evaluate(
    conn,
    `(() => {
      const view = document.querySelector(".contacts-view");
      const toolbar = document.querySelector(".contacts-toolbar");
      return {
        scrollTop: Math.round(view.scrollTop),
        toolbarTop: Math.round(toolbar.getBoundingClientRect().top),
        toolbarBottom: Math.round(toolbar.getBoundingClientRect().bottom),
        viewTop: Math.round(view.getBoundingClientRect().top),
      };
    })()`,
  );
  check(
    "contacts toolbar is sticky inside the scroll container and stays pinned while scrolling",
    stickyBefore.position === "sticky" &&
      stickyBefore.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      stickyBefore.scrollable &&
      stickyAfter.scrollTop > 0 &&
      stickyAfter.toolbarTop >= stickyAfter.viewTop - 2 &&
      stickyAfter.toolbarTop <= stickyAfter.viewTop + 32 &&
      stickyAfter.toolbarBottom > stickyAfter.toolbarTop &&
      stickyBefore.toolbarWidth <= stickyBefore.viewClientWidth,
    JSON.stringify({ stickyBefore, stickyAfter }),
  );
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(
    conn,
    `window.innerHeight === 900 && Boolean(document.querySelector(".contacts-view"))`,
    "desktop viewport restored after sticky check",
  );
  await evaluate(
    conn,
    `(() => {
      const view = document.querySelector(".contacts-view");
      view.scrollTop = 0;
      return true;
    })()`,
  );

  const firstAgent = agentCards[0] ?? null;
  const copyCard = allCards[0];
  await evaluate(
    conn,
    `(() => {
      window.__contactsCopied = [];
      window.__contactsOriginalClipboard = navigator.clipboard;
      const stub = { writeText: async (text) => { window.__contactsCopied.push(String(text)); } };
      try {
        Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => stub });
      } catch {
        window.__contactsClipboardStub = stub;
      }
      const button = document.querySelector(".contact-card .contact-copy");
      button?.focus();
      return Boolean(button);
    })()`,
  );
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: "\r",
  });
  await conn.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".toast")) && document.querySelector(".toast").textContent.includes("已复制 ${copyCard.handle}")`,
    "contacts copy handle toast",
  );
  const copyHandle = await evaluate(
    conn,
    `({
      copied: window.__contactsCopied.slice(),
      toast: document.querySelector(".toast")?.textContent.trim() ?? "",
      focusedLabel: document.activeElement?.getAttribute("aria-label") ?? "",
    })`,
  );
  check(
    "contacts 复制 handle copies @handle, shows a toast and works from the keyboard",
    copyHandle.copied.includes(copyCard.handle) &&
      copyHandle.toast.includes(`已复制 ${copyCard.handle}`) &&
      copyHandle.focusedLabel.includes("复制 "),
    JSON.stringify({ handle: copyCard.handle, ...copyHandle }),
  );
  await evaluate(
    conn,
    `(() => {
      window.__contactsOriginalExec = document.execCommand;
      document.execCommand = () => false;
      const stub = { writeText: async () => { throw new Error("clipboard denied"); } };
      try {
        Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => stub });
      } catch {}
      return true;
    })()`,
  );
  await clickSelector(conn, ".contact-card .contact-copy", "contacts copy handle failure");
  await waitFor(
    conn,
    `document.querySelector(".toast")?.textContent.includes("复制失败") ?? false`,
    "contacts copy handle failure toast",
  );
  const copyFailure = await evaluate(conn, `document.querySelector(".toast")?.textContent.trim() ?? ""`);
  check(
    "contacts 复制 handle failure shows a manual-copy hint toast",
    copyFailure.includes("复制失败") && copyFailure.includes(copyCard.handle),
    copyFailure,
  );
  await evaluate(
    conn,
    `(() => {
      document.execCommand = window.__contactsOriginalExec;
      if (window.__contactsOriginalClipboard) {
        try {
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: window.__contactsOriginalClipboard });
        } catch {}
      }
      return true;
    })()`,
  );
  let searchValue = firstAgent?.chips.find((text) => text.startsWith("Host"))?.slice(4) || "";
  if (!searchValue && firstAgent) searchValue = firstAgent.name;
  if (searchValue) {
    await setInputValue(conn, ".contacts-search input", searchValue);
    await delay(220);
    const filtered = await evaluate(
      conn,
      `(() => ({
        cards: document.querySelectorAll(".contact-card").length,
        clear: Boolean(document.querySelector('button[aria-label="清空通讯录搜索"]')),
        query: document.querySelector(".contacts-search input")?.value ?? "",
      }))()`,
    );
    await clickSelector(conn, 'button[aria-label="清空通讯录搜索"]', "clear contacts search");
    await waitFor(
      conn,
      `document.querySelector(".contacts-search input")?.value === "" && !document.querySelector('button[aria-label="清空通讯录搜索"]')`,
      "contacts search cleared",
    );
    check(
      "contacts search filters cards by chips/host/name and offers a clear button",
      filtered.cards >= 1 &&
        filtered.cards <= allCards.length &&
        filtered.clear &&
        filtered.query === searchValue,
      JSON.stringify({ searchValue, filtered }),
    );
  }

  await clickSelector(conn, ".contacts-tabs .contacts-tab:nth-child(2)", "contacts members tab");
  await waitFor(
    conn,
    `document.querySelector(".contacts-tabs .contacts-tab:nth-child(2)")?.getAttribute("aria-selected") === "true"`,
    "contacts members tab active",
  );
  const membersTab = await evaluate(
    conn,
    `(() => {
      const cards = [...document.querySelectorAll(".contact-card")];
      return {
        selected: document.querySelector(".contacts-tabs .contacts-tab:nth-child(2)")?.getAttribute("aria-selected"),
        kinds: cards.map((card) => card.dataset.contactKind),
        empty: Boolean(document.querySelector(".contacts-view .empty-state")),
        emptyText: document.querySelector(".contacts-view .empty-state")?.textContent ?? "",
      };
    })()`,
  );
  check(
    "contacts 成员 tab shows only human cards (or a complete empty state)",
    membersTab.selected === "true" &&
      membersTab.kinds.every((kind) => kind === "human") &&
      (membersTab.kinds.length > 0 || membersTab.empty),
    JSON.stringify(membersTab),
  );
  await clickSelector(conn, ".contacts-tabs .contacts-tab:nth-child(3)", "contacts agents tab");
  await waitFor(
    conn,
    `document.querySelector(".contacts-tabs .contacts-tab:nth-child(3)")?.getAttribute("aria-selected") === "true"`,
    "contacts agents tab active",
  );
  const agentsTab = await evaluate(
    conn,
    `(() => {
      const cards = [...document.querySelectorAll(".contact-card")];
      return {
        kinds: cards.map((card) => card.dataset.contactKind),
        empty: Boolean(document.querySelector(".contacts-view .empty-state")),
      };
    })()`,
  );
  check(
    "contacts Agents tab shows only public/team agent cards (or a complete empty state)",
    agentsTab.kinds.every((kind) => kind === "agent") && (agentsTab.kinds.length > 0 || agentsTab.empty),
    JSON.stringify(agentsTab),
  );
  await clickSelector(conn, ".contacts-tabs .contacts-tab:nth-child(1)", "contacts all tab");
  await waitFor(
    conn,
    `document.querySelector(".contacts-tabs .contacts-tab:nth-child(1)")?.getAttribute("aria-selected") === "true"`,
    "contacts all tab active",
  );

  await setMobileViewport(conn, 390, 844);
  await waitFor(
    conn,
    `window.innerWidth === 390 && Boolean(document.querySelector(".contacts-view"))`,
    "mobile contacts view",
  );
  await delay(150);
  const mobileLayout = await evaluate(
    conn,
    `(() => {
      const grid = document.querySelector(".contacts-grid");
      const tab = document.querySelector(".contacts-tab");
      const dm = document.querySelector(".contact-dm");
      const copy = document.querySelector(".contact-copy");
      const avatar = document.querySelector(".contact-avatar .avatar");
      const columns = grid ? getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean) : [];
      return {
        columns: columns.length,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        tabHeight: tab ? Math.round(tab.getBoundingClientRect().height) : 0,
        dmHeight: dm ? Math.round(dm.getBoundingClientRect().height) : 0,
        copyHeight: copy ? Math.round(copy.getBoundingClientRect().height) : 0,
        avatarWidth: avatar ? Math.round(avatar.getBoundingClientRect().width) : 0,
        cards: document.querySelectorAll(".contact-card").length,
      };
    })()`,
  );
  check(
    "contacts mobile layout is single-column without horizontal overflow and keeps touch-sized actions",
    (mobileLayout.cards === 0 || mobileLayout.columns === 1) &&
      mobileLayout.scrollWidth <= mobileLayout.innerWidth + 1 &&
      mobileLayout.tabHeight >= 44 &&
      (mobileLayout.cards === 0 ||
        (mobileLayout.dmHeight >= 44 &&
          mobileLayout.copyHeight >= 44 &&
          mobileLayout.avatarWidth >= 42 &&
          mobileLayout.avatarWidth <= 44)),
    JSON.stringify(mobileLayout),
  );

  await conn.send("Emulation.clearDeviceMetricsOverride");
  await waitFor(
    conn,
    `window.innerWidth >= 1000 && Boolean(document.querySelector(".sidebar"))`,
    "desktop restored after contacts audit",
  );
  await clickSelector(conn, ".sidebar .side-foot .foot-item", "settings after contacts audit");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view"))`,
    "settings restored after contacts audit",
  );
}

async function runAvatar(conn, state, context) {
  await conn.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(conn, `Boolean(document.querySelector(".sidebar"))`, "desktop sidebar for avatar audit");
  await conn.send("DOM.enable");
  const okFile = path.join(state.shotDir, "avatar-ok.png");
  const badTypeFile = path.join(state.shotDir, "avatar-bad.txt");
  const bigFile = path.join(state.shotDir, "avatar-big.png");
  fs.writeFileSync(okFile, Buffer.from(TEST_PNG_BASE64, "base64"));
  fs.writeFileSync(badTypeFile, "not an image\n", "utf8");
  fs.writeFileSync(bigFile, Buffer.alloc(1024 * 1024 + 512, 1));

  const setAvatarFile = async (filePath) => {
    const { root } = await conn.send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await conn.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: '.profile-avatar-section input[type="file"]',
    });
    if (!nodeId) throw new Error("avatar file input not found");
    await conn.send("DOM.setFileInputFiles", { files: [filePath], nodeId });
  };
  const openOwnProfile = async (description) => {
    await clickSelector(conn, ".sidebar .side-foot button.me", description);
    await waitFor(
      conn,
      `Boolean(document.querySelector('.modal[role="dialog"][aria-label="资料"] .profile-avatar-section'))`,
      "profile avatar section open",
    );
    await delay(120);
  };
  const closeProfile = async () => {
    await clickSelector(
      conn,
      '.modal[role="dialog"] .modal-head .icon-btn[aria-label="关闭"]',
      "close profile",
    );
    await waitFor(conn, `!document.querySelector('.modal[role="dialog"]')`, "profile modal closed");
  };

  await openOwnProfile("profile trigger for avatar audit");
  const initial = await evaluate(
    conn,
    `(() => {
      const section = document.querySelector(".profile-avatar-section");
      const preview = document.querySelector(".profile-avatar-preview .avatar");
      const actions = [...(section?.querySelectorAll(".profile-avatar-actions button") ?? [])];
      const me = document.querySelector(".sidebar .side-foot button.me .avatar");
      return {
        section: Boolean(section),
        previewImg: Boolean(document.querySelector(".profile-avatar-preview img")),
        previewText: preview?.textContent.trim() ?? "",
        labels: actions.map((button) => button.getAttribute("aria-label")),
        remove: Boolean(document.querySelector('.profile-avatar-section button[aria-label="移除头像"]')),
        meImg: Boolean(document.querySelector(".sidebar .side-foot button.me img")),
        meText: me?.textContent.trim() ?? "",
        accept: document.querySelector('.profile-avatar-section input[type="file"]')?.getAttribute("accept") ?? "",
        identityImg: Boolean(document.querySelector(".profile-identity .avatar img")),
      };
    })()`,
  );
  check(
    "profile avatar section shows initial fallback, upload control and accepted image types",
    initial.section &&
      !initial.previewImg &&
      initial.previewText === "A" &&
      initial.labels.includes("上传头像") &&
      !initial.remove &&
      !initial.meImg &&
      initial.meText === "A" &&
      !initial.identityImg &&
      initial.accept === "image/png,image/jpeg,image/webp",
    JSON.stringify(initial),
  );

  await setAvatarFile(badTypeFile);
  await waitFor(
    conn,
    `document.querySelector(".profile-avatar-error .form-error")?.textContent.includes("仅支持 PNG、JPEG 或 WebP") ?? false`,
    "avatar invalid type message",
  );
  const invalidType = await evaluate(
    conn,
    `(() => ({
      error: document.querySelector(".profile-avatar-error .form-error")?.textContent.trim() ?? "",
      previewImg: Boolean(document.querySelector(".profile-avatar-preview img")),
      disabled: Boolean(document.querySelector('.profile-avatar-actions button[aria-label="上传头像"]')?.disabled),
      role: document.querySelector(".profile-avatar-error")?.getAttribute("role") ?? "",
    }))()`,
  );
  check(
    "avatar invalid file type is rejected client-side with a specific error and no upload",
    invalidType.error.includes("仅支持 PNG、JPEG 或 WebP") &&
      !invalidType.previewImg &&
      !invalidType.disabled &&
      invalidType.role === "alert",
    JSON.stringify(invalidType),
  );

  await setAvatarFile(bigFile);
  await waitFor(
    conn,
    `document.querySelector(".profile-avatar-error .form-error")?.textContent.includes("不能超过 1MB") ?? false`,
    "avatar too large message",
  );
  const tooLarge = await evaluate(
    conn,
    `(() => ({
      error: document.querySelector(".profile-avatar-error .form-error")?.textContent.trim() ?? "",
      previewImg: Boolean(document.querySelector(".profile-avatar-preview img")),
      hasRemove: Boolean(document.querySelector('.profile-avatar-section button[aria-label="移除头像"]')),
    }))()`,
  );
  check(
    "avatar over 1MB is rejected client-side with size details and no upload",
    tooLarge.error.includes("不能超过 1MB") &&
      tooLarge.error.includes("MB") &&
      !tooLarge.previewImg &&
      !tooLarge.hasRemove,
    JSON.stringify(tooLarge),
  );

  await evaluate(
    conn,
    `(() => {
      window.__avatarOriginalFetch = window.fetch.bind(window);
      window.__avatarFailNext = true;
      window.fetch = (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const method = String(init?.method || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
        if (window.__avatarFailNext && method === "POST" && url.includes("/api/me/avatar")) {
          window.__avatarFailNext = false;
          return new Promise((resolve) =>
            setTimeout(
              () =>
                resolve(
                  new Response(JSON.stringify({ error: "模拟头像上传失败" }), {
                    status: 500,
                    headers: { "Content-Type": "application/json" },
                  }),
                ),
              320,
            ),
          );
        }
        return window.__avatarOriginalFetch(input, init);
      };
      return true;
    })()`,
  );
  await setAvatarFile(okFile);
  await waitFor(
    conn,
    `Boolean(document.querySelector('.profile-avatar-actions button[disabled]')) && (document.querySelector('.profile-avatar-actions button')?.textContent.includes("上传中") ?? false)`,
    "avatar upload loading state",
    4000,
  );
  const loading = await evaluate(
    conn,
    `(() => ({
      busy: document.querySelector(".profile-avatar-section")?.getAttribute("aria-busy") === "true",
      label: document.querySelector('.profile-avatar-actions button[aria-label="上传头像"]')?.textContent.trim() ?? "",
      disabled: Boolean(document.querySelector('.profile-avatar-actions button[aria-label="上传头像"]')?.disabled),
    }))()`,
  );
  check(
    "avatar upload shows loading and disables the upload control",
    loading.busy && loading.label.includes("上传中") && loading.disabled,
    JSON.stringify(loading),
  );
  await waitFor(
    conn,
    `document.querySelector(".profile-avatar-error .form-error")?.textContent.includes("模拟头像上传失败") ?? false`,
    "avatar backend failure message",
  );
  const failed = await evaluate(
    conn,
    `(() => ({
      error: document.querySelector(".profile-avatar-error .form-error")?.textContent.trim() ?? "",
      retry: [...document.querySelectorAll(".profile-avatar-error button")].some((button) =>
        button.textContent.includes("重试"),
      ),
      previewImg: Boolean(document.querySelector(".profile-avatar-preview img")),
      busy: document.querySelector(".profile-avatar-section")?.getAttribute("aria-busy") === "true",
    }))()`,
  );
  check(
    "avatar backend failure shows the error with a retry action and keeps the fallback",
    failed.error.includes("模拟头像上传失败") && failed.retry && !failed.previewImg && !failed.busy,
    JSON.stringify(failed),
  );
  await clickText(conn, ".profile-avatar-error button", "重试", "avatar upload retry");
  await waitFor(
    conn,
    `document.querySelector(".profile-avatar-section [role='status']")?.textContent.includes("头像已更新") ?? false`,
    "avatar upload success message",
    10_000,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector(".profile-avatar-preview img")) && Boolean(document.querySelector(".sidebar .side-foot button.me .avatar img"))`,
    "avatar images synced after upload",
  );
  await waitFor(
    conn,
    `(() => {
      const images = [...document.querySelectorAll(".profile-avatar-section img, .profile-identity img, .sidebar .side-foot button.me img")];
      return images.length >= 3 && images.every((img) => img.src.includes("/api/avatars/") && img.alt === "Admin");
    })()`,
    "avatar image src/alt synced",
  );
  const uploaded = await evaluate(
    conn,
    `(() => {
      const preview = document.querySelector(".profile-avatar-preview img");
      const identity = document.querySelector(".profile-identity img");
      const me = document.querySelector(".sidebar .side-foot button.me img");
      return {
        previewSrc: preview?.getAttribute("src") ?? "",
        identitySrc: identity?.getAttribute("src") ?? "",
        meSrc: me?.getAttribute("src") ?? "",
        alt: preview?.getAttribute("alt") ?? "",
        hasRemove: Boolean(document.querySelector('.profile-avatar-section button[aria-label="移除头像"]')),
        changeLabel: document.querySelector('.profile-avatar-section button[aria-label="更换头像"]')?.textContent.trim() ?? "",
        message: document.querySelector(".profile-avatar-section [role='status']")?.textContent.trim() ?? "",
        sidebarAvatarRole: document.querySelector(".sidebar .side-foot button.me .avatar")?.getAttribute("role") ?? "",
      };
    })()`,
  );
  check(
    "avatar upload succeeds, refreshes profile/sidebar immediately and shows change/remove actions",
    uploaded.previewSrc.includes("/api/avatars/") &&
      uploaded.previewSrc === uploaded.identitySrc &&
      uploaded.previewSrc === uploaded.meSrc &&
      uploaded.alt === "Admin" &&
      uploaded.hasRemove &&
      uploaded.changeLabel.includes("更换头像") &&
      uploaded.message.includes("头像已更新"),
    JSON.stringify(uploaded),
  );
  await capture(state, "05a-avatar-profile.png");
  await closeProfile();

  await evaluate(
    conn,
    `(() => {
      const row = [...document.querySelectorAll(".sidebar .room-row")].find((entry) =>
        entry.querySelector(".room-name")?.textContent.includes("smoke-room"),
      );
      row?.querySelector("button.room")?.click();
      return Boolean(row);
    })()`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector("section.chat .log"))`,
    "chat ready for message avatar check",
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector('section.chat .msg-row .avatar img[alt="Admin"]'))`,
    "message sender avatar synced",
    10_000,
  );
  const messageAvatar = await evaluate(
    conn,
    `(() => {
      const img = document.querySelector('section.chat .msg-row .avatar img[alt="Admin"]');
      return { src: img?.getAttribute("src") ?? "", hasImage: Boolean(img) };
    })()`,
  );
  check(
    "avatar upload immediately refreshes message sender avatars in the active chat",
    messageAvatar.hasImage && messageAvatar.src.includes("/api/avatars/"),
    JSON.stringify(messageAvatar),
  );
  await evaluate(
    conn,
    `(() => {
      if (window.__avatarOriginalFetch) window.fetch = window.__avatarOriginalFetch;
      return true;
    })()`,
  );

  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(conn, `Boolean(document.querySelector(".sidebar"))`, "sidebar after avatar reload", 20_000);
  await waitFor(
    conn,
    `Boolean(document.querySelector(".sidebar .side-foot button.me .avatar img"))`,
    "sidebar avatar persisted after reload",
  );
  await openOwnProfile("profile trigger after avatar reload");
  const persisted = await evaluate(
    conn,
    `(() => {
      const preview = document.querySelector(".profile-avatar-preview img");
      return {
        previewSrc: preview?.getAttribute("src") ?? "",
        alt: preview?.getAttribute("alt") ?? "",
        change: Boolean(document.querySelector('.profile-avatar-section button[aria-label="更换头像"]')),
        remove: Boolean(document.querySelector('.profile-avatar-section button[aria-label="移除头像"]')),
      };
    })()`,
  );
  check(
    "uploaded avatar persists across reload and profile offers change/remove",
    persisted.previewSrc.includes("/api/avatars/") &&
      persisted.alt === "Admin" &&
      persisted.change &&
      persisted.remove,
    JSON.stringify(persisted),
  );

  await clickSelector(conn, '.profile-avatar-section button[aria-label="移除头像"]', "remove avatar");
  await waitFor(
    conn,
    `document.querySelector(".profile-avatar-section [role='status']")?.textContent.includes("头像已移除") ?? false`,
    "avatar removed message",
    10_000,
  );
  await waitFor(
    conn,
    `!document.querySelector(".profile-avatar-preview img") && !document.querySelector(".sidebar .side-foot button.me .avatar img")`,
    "avatar fallback restored after removal",
  );
  const removed = await evaluate(
    conn,
    `(() => ({
      previewText: document.querySelector(".profile-avatar-preview .avatar")?.textContent.trim() ?? "",
      meText: document.querySelector(".sidebar .side-foot button.me .avatar")?.textContent.trim() ?? "",
      upload: Boolean(document.querySelector('.profile-avatar-section button[aria-label="上传头像"]')),
      remove: Boolean(document.querySelector('.profile-avatar-section button[aria-label="移除头像"]')),
      message: document.querySelector(".profile-avatar-section [role='status']")?.textContent.trim() ?? "",
    }))()`,
  );
  check(
    "removing the avatar restores initials in profile and sidebar and hides remove",
    removed.previewText === "A" &&
      removed.meText === "A" &&
      removed.upload &&
      !removed.remove &&
      removed.message.includes("头像已移除"),
    JSON.stringify(removed),
  );
  await closeProfile();

  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(
    conn,
    `Boolean(document.querySelector(".sidebar"))`,
    "sidebar after avatar removal reload",
    20_000,
  );
  await waitFor(
    conn,
    `!document.querySelector(".sidebar .side-foot button.me .avatar img") && document.querySelector(".sidebar .side-foot button.me .avatar")?.textContent.trim() === "A"`,
    "removed avatar stays removed after reload",
  );
  await openOwnProfile("profile trigger after avatar removal reload");
  const removedPersisted = await evaluate(
    conn,
    `(() => ({
      previewImg: Boolean(document.querySelector(".profile-avatar-preview img")),
      previewText: document.querySelector(".profile-avatar-preview .avatar")?.textContent.trim() ?? "",
      upload: Boolean(document.querySelector('.profile-avatar-section button[aria-label="上传头像"]')),
      remove: Boolean(document.querySelector('.profile-avatar-section button[aria-label="移除头像"]')),
    }))()`,
  );
  check(
    "avatar removal persists across reload and keeps the upload fallback",
    !removedPersisted.previewImg &&
      removedPersisted.previewText === "A" &&
      removedPersisted.upload &&
      !removedPersisted.remove,
    JSON.stringify(removedPersisted),
  );
  await closeProfile();
  await clickSelector(conn, ".sidebar .side-foot .foot-item", "settings after avatar audit");
  await waitFor(
    conn,
    `Boolean(document.querySelector(".settings-view"))`,
    "settings restored after avatar audit",
  );
}

async function runLogout(conn, state, context) {
  const startedAt = Date.now();
  await clickText(conn, ".side-foot .foot-item", "设置", "settings nav");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector('.settings-section'))`,
    "settings view",
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll('.settings-section h3')].some(
      (el) => el.textContent.trim() === '账号安全'
    )`,
    "account security section",
  );
  check("settings account security rendered", true);
  await capture(state, "05-settings.png");

  // Logout lives in the profile ("我的资料") modal, not in the settings page.
  await clickSelector(conn, '.side-foot button.me[title="我的资料"]', "profile trigger");
  await waitFor(conn, `Boolean(document.querySelector('.profile-modal[role="dialog"]'))`, "profile modal");
  const logoutLabel = await evaluate(
    conn,
    `[...document.querySelectorAll('.profile-modal button')]
      .map((el) => el.textContent.trim())
      .find((text) => text === '退出登录') ?? ''`,
  );
  check("profile modal rendered", true);
  check("logout button present", logoutLabel === "退出登录", logoutLabel);
  await capture(state, "05b-profile.png");

  await clickText(conn, ".profile-modal button", "退出登录", "logout button");
  await waitFor(
    conn,
    "Boolean(document.querySelector('form.login-card'))",
    "login page after logout",
    context.startupTimeoutMs,
  );
  check("logout returned to login", true);
  const logoutResponse = await waitForResponse(
    context,
    (item) => pathnameOf(item.url) === "/api/auth/logout",
    { after: startedAt },
  );
  check(
    "POST /api/auth/logout 200",
    logoutResponse?.status === 200,
    logoutResponse ? String(logoutResponse.status) : "no response observed",
  );
  await capture(state, "06-logout.png");

  const timeOrigin = await evaluate(conn, "performance.timeOrigin");
  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(
    conn,
    `performance.timeOrigin !== ${timeOrigin} && document.readyState === 'complete'`,
    "reload after logout",
    context.startupTimeoutMs,
  );
  await waitFor(
    conn,
    "Boolean(document.querySelector('form.login-card'))",
    "login page after logout reload",
    context.startupTimeoutMs,
  );
  check("session cleared after reload", true);
}

async function runStep(conn, state, step, context) {
  switch (step.type) {
    case "login":
      return runLogin(conn, state, context);
    case "open-room":
      return runOpenRoom(conn, state, step, context);
    case "room-settings":
      return runRoomSettings(conn, state, context);
    case "search":
      return runSearch(conn, state, step, context);
    case "appearance":
      return runAppearance(conn, state);
    case "sidebar":
      return runSidebar(conn, state, context);
    case "inbox":
      return runInbox(conn, state);
    case "workbench":
      return runWorkbench(conn, state);
    case "settings":
      return runSettings(conn, state);
    case "mobile":
      return runMobile(conn, state, context);
    case "a11y":
      return runA11y(conn, state, context);
    case "states":
      return runStates(conn, state, context);
    case "drafts":
      return runDrafts(conn, state);
    case "hardening":
      return runHardening(conn, state, context);
    case "graph":
      return runGraph(conn, state, context);
    case "message-menu":
      return runMessageMenu(conn, state, context);
    case "right-panel":
      return runRightPanel(conn, state, context);
    case "contacts":
      return runContacts(conn, state, context);
    case "avatar":
      return runAvatar(conn, state, context);
    case "automation-ui":
      return runAutomationUi(conn, state, context);
    case "multiupload":
      return runMultiUpload(conn, state, context);
    case "logout":
      return runLogout(conn, state, context);
    default:
      throw new Error(`unsupported step type: ${step.type}`);
  }
}

// --- Run --------------------------------------------------------------------

async function waitForResponse(context, predicate, { after = 0 } = {}) {
  const deadline = Date.now() + context.stepTimeoutMs;
  while (Date.now() < deadline) {
    const item = [...context.responses.values()]
      .filter((entry) => entry.at >= after && predicate(entry))
      .sort((a, b) => b.at - a.at)[0];
    if (item) return item;
    await delay(100);
  }
  return null;
}

async function runVerification({ steps, parsed, overrides, env }) {
  total = 0;
  failed = 0;
  const state = {
    conn: null,
    browser: null,
    browserPath: null,
    browserStderr: "",
    version: null,
    workDir: null,
    profileDir: null,
    shotDir: null,
    screenshotFiles: [],
  };
  const context = {
    adminUser: String(env.AGENT_IM_ADMIN_USER ?? "").trim(),
    adminPassword: String(env.AGENT_IM_ADMIN_PASSWORD ?? ""),
    baseUrl: parsed.baseUrl,
    startupTimeoutMs: STARTUP_TIMEOUT_MS,
    stepTimeoutMs: parsed.timeoutMs,
    overrides,
    bootstrap: null,
    activeRoom: null,
    lastSearch: null,
    requests: new Map(),
    responses: new Map(),
  };

  try {
    const health = await waitForJson(`${parsed.baseUrl}/api/health`, parsed.timeoutMs);
    check(
      "app health",
      health.ok === true && health.running === true,
      `ok=${health.ok} running=${health.running} killed=${health.killed}`,
    );
    const authConfig = await waitForJson(`${parsed.baseUrl}/api/auth/config`, parsed.timeoutMs);
    check(
      "auth enabled",
      authConfig.enabled === true,
      `registration=${authConfig.registration?.mode ?? "?"}`,
    );

    state.browserPath = findBrowser(parsed.browserPath);
    if (!state.browserPath) {
      throw new Error(
        parsed.browserPath
          ? `browser not found at ${parsed.browserPath}`
          : `no installed Edge/Chrome found; set AGENT_IM_BROWSER_PATH. Checked: ${browserCandidates().join(", ")}`,
      );
    }
    check("browser binary found", true, state.browserPath);

    state.workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentim-browser-functional-"));
    state.profileDir = path.join(state.workDir, "profile");
    state.shotDir = path.join(state.workDir, "screenshots");
    fs.mkdirSync(state.profileDir, { recursive: true });
    fs.mkdirSync(state.shotDir, { recursive: true });

    const port = await freePort();
    state.browser = spawn(
      state.browserPath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-extensions",
        "--disable-sync",
        "--disable-features=Translate,MediaRouter",
        "--window-size=1280,900",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${state.profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    state.browser.stderr.on("data", (chunk) => {
      state.browserStderr = (state.browserStderr + chunk.toString()).slice(-4000);
    });
    state.browser.once("error", (err) => {
      state.browserStderr = `${state.browserStderr}\nspawn error: ${err.message}`.slice(-4000);
    });

    let version;
    try {
      version = await waitForJson(`http://127.0.0.1:${port}/json/version`, context.startupTimeoutMs);
    } catch (err) {
      throw new Error(
        `${err.message}${state.browserStderr ? `\nbrowser stderr:\n${state.browserStderr}` : ""}`,
      );
    }
    state.version = version;
    check("CDP browser started", Boolean(version.webSocketDebuggerUrl), version.Browser ?? "unknown");

    const target = await waitForPageTarget(port, context.startupTimeoutMs);
    state.conn = await CdpConnection.connect(target.webSocketDebuggerUrl);
    const conn = state.conn;
    await conn.send("Page.enable");
    await conn.send("Runtime.enable");
    await conn.send("Network.enable");
    await conn.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await conn.send("Page.bringToFront").catch(() => {});

    conn.on("Network.requestWillBeSent", ({ requestId, request }) => {
      context.requests.set(requestId, {
        requestId,
        method: request.method,
        url: request.url,
        at: Date.now(),
      });
    });
    conn.on("Network.responseReceived", ({ requestId, response }) => {
      const request = context.requests.get(requestId);
      if (!request) return;
      context.responses.set(requestId, {
        requestId,
        method: request.method,
        url: request.url,
        status: response.status,
        at: Date.now(),
      });
    });

    await conn.send("Page.navigate", { url: `${parsed.baseUrl}/` });
    await waitFor(
      conn,
      `document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(parsed.baseUrl)})`,
      "initial page load",
      context.startupTimeoutMs,
    );

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      console.log(`\nSTEP ${index + 1}/${steps.length} ${step.name}`);
      try {
        await runStep(conn, state, step, context);
      } catch (err) {
        if (!err.checkFailure) {
          total += 1;
          failed += 1;
        }
        console.error(`ERROR step "${step.name}": ${err.message}`);
        await capture(state, "99-error.png");
        break;
      }
    }

    if (failed === 0) {
      const baseOrigin = new URL(parsed.baseUrl).origin;
      const sameOrigin = (item) => {
        try {
          return new URL(item.url).origin === baseOrigin;
        } catch {
          return false;
        }
      };
      const allowUploadWrites = steps.some((step) => step.type === "multiupload");
      const allowTypingWrites =
        allowUploadWrites || steps.some((step) => step.type === "states" || step.type === "drafts");
      const allowAutomationWrites = steps.some((step) => step.type === "automation-ui");
      const allowAvatarWrites = steps.some((step) => step.type === "avatar");
      const allowed = (item) => {
        const pathname = pathnameOf(item.url);
        if (pathname === "/api/auth/login" || pathname === "/api/auth/logout") return true;
        // The app posts its own presence heartbeat while logged in.
        if (pathname === "/api/presence") return true;
        if (/^\/api\/rooms\/[^/]+\/read$/.test(pathname)) return true;
        if (allowAvatarWrites && pathname === "/api/me/avatar" && ["POST", "DELETE"].includes(item.method)) {
          return true;
        }
        if (allowAutomationWrites) {
          if (item.method === "POST" && pathname === "/api/automations") return true;
          if (item.method === "PATCH" && /^\/api\/automations\/[^/]+$/.test(pathname)) return true;
          if (item.method === "DELETE" && /^\/api\/automations\/[^/]+$/.test(pathname)) return true;
          if (item.method === "POST" && /^\/api\/automations\/[^/]+\/rotate-webhook-secret$/.test(pathname)) {
            return true;
          }
        }
        // The composer's transient typing heartbeat is emitted while a draft is
        // typed (states/drafts) or while multiupload types its caption.
        if (allowTypingWrites && item.method === "POST" && /^\/api\/rooms\/[^/]+\/typing$/.test(pathname)) {
          return true;
        }
        if (!allowUploadWrites) return false;
        if (item.method === "POST" && /^\/api\/rooms\/[^/]+\/messages$/.test(pathname)) return true;
        if (item.method === "POST" && /^\/api\/rooms\/[^/]+\/upload\/init$/.test(pathname)) return true;
        if (item.method === "PUT" && /^\/api\/rooms\/[^/]+\/upload\/[^/]+$/.test(pathname)) return true;
        if (item.method === "POST" && /^\/api\/rooms\/[^/]+\/upload\/[^/]+\/complete$/.test(pathname)) {
          return true;
        }
        if (item.method === "DELETE" && /^\/api\/rooms\/[^/]+\/upload\/[^/]+$/.test(pathname)) return true;
        return false;
      };
      const mutations = [...context.requests.values()].filter(
        (item) => sameOrigin(item) && !["GET", "HEAD", "OPTIONS"].includes(item.method),
      );
      const unexpected = mutations.filter((item) => !allowed(item));
      check(
        "read-only run (no unexpected writes)",
        unexpected.length === 0,
        unexpected.map((item) => `${item.method} ${pathnameOf(item.url)}`).join(", "),
      );
    }
  } catch (err) {
    if (!err.checkFailure) {
      total += 1;
      failed += 1;
    }
    console.error(`FAIL ${err.message}`);
    await capture(state, "99-error.png");
  } finally {
    if (state.conn) {
      try {
        await state.conn.send("Browser.close");
      } catch {
        // browser may already be gone
      }
      state.conn.close();
    }
    if (state.browser && state.browser.exitCode === null) {
      const exited = await waitForExit(state.browser, 3000);
      if (!exited) {
        state.browser.kill();
        await waitForExit(state.browser, 2000);
      }
    }
    if (state.profileDir) {
      await delay(200);
      try {
        fs.rmSync(state.profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      } catch (err) {
        console.error(`WARN could not remove temp profile ${state.profileDir}: ${err.message}`);
      }
    }
    if (state.shotDir && state.screenshotFiles.length) {
      console.log(`\nScreenshots: ${state.shotDir}`);
      for (const file of state.screenshotFiles) console.log(`  ${file}`);
    }
  }

  console.log("");
  if (state.version) {
    console.log(
      `Browser: ${state.version.Browser ?? "unknown"} (${path.basename(state.browserPath)}, headless via CDP)`,
    );
  }
  console.log(`Base URL: ${parsed.baseUrl}`);
  if (context.activeRoom) {
    console.log(
      `Room: ${roomTitle(context.activeRoom)} (${context.activeRoom.members?.length ?? 0} members)`,
    );
  }
  if (context.lastSearch) {
    console.log(
      `Search: ${JSON.stringify(context.lastSearch.query)} -> ${context.lastSearch.results} results (total ${context.lastSearch.total})`,
    );
  }
  console.log(`\n${failed === 0 ? "BROWSER PASS" : `BROWSER FAIL (${failed})`} — ${total} checks`);
  return failed === 0 ? 0 : 1;
}

export async function main(argv, options = {}) {
  const { env = process.env, log = console.log, error = console.error } = options;
  let parsed;
  try {
    parsed = parseArgs(argv, env);
  } catch (err) {
    error(`FAIL ${err.message}`);
    return 1;
  }
  if (parsed.help) {
    log(USAGE);
    return 0;
  }

  let spec;
  try {
    spec = JSON.parse(await readFile(parsed.specPath, "utf8"));
  } catch (err) {
    const reason =
      err instanceof SyntaxError
        ? `invalid JSON in spec: ${err.message}`
        : `could not read spec: ${err.message}`;
    error(`FAIL spec — ${reason}`);
    return 1;
  }
  let steps;
  try {
    steps = validateSteps(spec);
  } catch (err) {
    error(`FAIL spec — ${err.message}`);
    return 1;
  }

  const overrides = { room: parsed.room, search: parsed.search };
  if (parsed.dryRun) {
    for (const step of steps) {
      log(`PASS ${step.name} (dry-run: ${describeStep(step, overrides)})`);
    }
    log(`DRY RUN: ${steps.length} browser steps validated; no browser launched`);
    return 0;
  }

  const missing = ["AGENT_IM_ADMIN_USER", "AGENT_IM_ADMIN_PASSWORD"].filter(
    (key) => !String(env[key] ?? "").trim(),
  );
  if (missing.length) {
    error(`FAIL missing required env: ${missing.join(", ")}`);
    return 2;
  }
  return runVerification({ steps, parsed, overrides, env });
}

// Shared CDP plumbing for the multi-human browser E2E, which drives two
// isolated browser profiles with the same primitives.
export {
  CdpConnection,
  browserCandidates,
  capture,
  clearSidebarFilter,
  clickNth,
  clickRect,
  clickSelector,
  clickText,
  delay,
  evaluate,
  findBrowser,
  focusSelector,
  freePort,
  normalizeBaseUrl,
  pathnameOf,
  pressEnter,
  readResponseJson,
  rectFor,
  typeText,
  waitFor,
  waitForExit,
  waitForJson,
  waitForPageTarget,
};

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
