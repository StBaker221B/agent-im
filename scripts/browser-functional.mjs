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
// Scope: DOM flows only, read-only except the login session. The supported
// steps are login, open-room, room-settings, search, logout. The verifier does
// not create or delete rooms, agents, users, tasks, or messages. Opening a room
// may write the viewer's read watermark (POST /api/rooms/:id/read); that is the
// only allowed write besides login/logout, and the final audit asserts no other
// same-origin mutation happened. Screenshots go to a temp dir; passwords,
// cookies, tokens, and response bodies are never printed.

import { spawn } from "node:child_process";
import fs from "node:fs";
import "../engine/src/config.mjs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "http://127.0.0.1:8790";
export const DEFAULT_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const STEP_TYPES = new Set(["login", "open-room", "room-settings", "search", "logout"]);
const DEFAULT_STEP_NAMES = {
  login: "login",
  "open-room": "open room",
  "room-settings": "room settings modal",
  search: "search",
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
  if (!target) return rooms[0] ?? null;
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
  check(
    "bootstrap rooms rendered",
    roomRows === bootstrap.rooms.length,
    `${roomRows} rows / ${bootstrap.rooms.length} rooms`,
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
        mode: root.querySelector('select[name="mode"]')?.value ?? null,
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
    Boolean(modal.visibility) && Boolean(modal.mode) && modal.budget !== null && modal.leader !== null,
    `visibility=${modal.visibility} invitePolicy=${modal.invitePolicy ?? "not served"} mode=${modal.mode} budget=${modal.budget} leader=${modal.leader}`,
  );
  const expectedVisibility = room.visibility ?? "private";
  const expectedInvitePolicy = room.invitePolicy ?? "members";
  const expectedMode = room.mode === "discussion" ? "discussion" : "brief";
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
  check("room settings mode value", modal.mode === expectedMode, `${modal.mode} / ${expectedMode}`);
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
  const logoutLabel = await evaluate(
    conn,
    `[...document.querySelectorAll('.settings-actions button')]
      .map((el) => el.textContent.trim())
      .find((text) => text === '退出登录') ?? ''`,
  );
  check("settings account security rendered", true);
  check("logout button present", logoutLabel === "退出登录", logoutLabel);
  await capture(state, "05-settings.png");

  await clickText(conn, ".settings-actions button", "退出登录", "logout button");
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
      const allowed = (item) => {
        const pathname = pathnameOf(item.url);
        if (pathname === "/api/auth/login" || pathname === "/api/auth/logout") return true;
        return /^\/api\/rooms\/[^/]+\/read$/.test(pathname);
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
