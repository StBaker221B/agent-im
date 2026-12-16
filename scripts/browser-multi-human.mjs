// Browser multi-human E2E against a running Agent IM control plane.
//
// The existing browser-functional.mjs verifier is read-only. This script adds
// the mutating two-human journey, so it owns temporary fixtures and cleans up
// on every path:
//
//   API setup : admin login, temporary human B via open registration, temporary
//               group room with an existing runtime=script agent (no model is
//               invoked; scripted replies are allowed).
//   Browser A : admin login -> open room -> invite B in the invite dialog ->
//               send a message.
//   Browser B : temporary human login -> sees the room and unread badge ->
//               reads (clears) -> sends a message through the composer.
//   Read state: B's unread stays when A marks read through the UI; B clears it
//               by opening the room.
//   Removal   : A removes B in the invite dialog; A's member count drops; B
//               loses the sidebar row and all /api/rooms/:id access (404).
//   Cleanup   : delete the temporary room and user, revoke sessions, verify the
//               pilot rooms and the script agent's memberships are intact.
//
// Two isolated headless Edge/Chrome profiles are driven over CDP by reusing
// the browser-functional.mjs plumbing. No Playwright/Puppeteer dependency.
//
//   node scripts/browser-multi-human.mjs
//   node scripts/browser-multi-human.mjs --dry-run
//   AGENT_IM_BASE_URL=http://127.0.0.1:8790 node scripts/browser-multi-human.mjs
//
// Env:
//   AGENT_IM_ADMIN_USER / AGENT_IM_ADMIN_PASSWORD  admin credentials
//   AGENT_IM_E2E_AGENT                             existing script-runtime agent (required)
//   AGENT_IM_BROWSER_PATH                          Edge/Chrome executable override
//
// Tokens and passwords are never printed.

import "../engine/src/config.mjs";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  CdpConnection,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  browserCandidates,
  capture,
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
} from "./browser-functional.mjs";

const STARTUP_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const USAGE = `Usage: node scripts/browser-multi-human.mjs [options]

Options:
  --base-url <url>       Target origin (default: AGENT_IM_BASE_URL or ${DEFAULT_BASE_URL})
  --browser-path <path>  Edge/Chrome executable (default: AGENT_IM_BROWSER_PATH or auto-detect)
  --timeout-ms <ms>      Per-step timeout (default: ${DEFAULT_TIMEOUT_MS})
  --dry-run              Validate options and print the scenario; no browser/API calls
  -h, --help             Show this help

Env: AGENT_IM_ADMIN_USER / AGENT_IM_ADMIN_PASSWORD / AGENT_IM_E2E_AGENT (required),
AGENT_IM_BROWSER_PATH (optional).`;

export const SCENARIO_STEPS = [
  { id: "setup", name: "setup: temporary human B + temporary script-agent room via API" },
  { id: "browser-a-login", name: "browser A (admin) login and open the temporary room" },
  { id: "browser-a-invite", name: "browser A invites human B through the invite dialog" },
  { id: "browser-a-message", name: "browser A sends a message; B's unread appears" },
  { id: "browser-b-login", name: "browser B login; B sees the room and unread badge" },
  { id: "independent-read", name: "browser A marks read; B's unread stays; B reads and clears" },
  { id: "browser-b-message", name: "browser B sends a message; browser A renders it" },
  { id: "browser-b-loses-room", name: "browser A removes B; B loses the room and API access" },
  { id: "cleanup", name: "cleanup: delete the temporary room/user and verify pilot baselines" },
];

let total = 0;
let failed = 0;
let base = DEFAULT_BASE_URL;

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

function safeCheck(name, ok, detail = "") {
  total += 1;
  if (ok) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
    return;
  }
  failed += 1;
  console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}

function normalizeTimeout(value) {
  const timeoutMs = typeof value === "string" && value.trim() ? Number(value) : value;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeout must be an integer between 1 and ${MAX_TIMEOUT_MS} ms`);
  }
  return timeoutMs;
}

function normalizePath(value) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error("--browser-path requires a non-empty value");
  return text;
}

export function parseArgs(argv, env = process.env) {
  const parsed = {
    baseUrl: env.AGENT_IM_BASE_URL || DEFAULT_BASE_URL,
    browserPath: env.AGENT_IM_BROWSER_PATH || null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    dryRun: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected positional argument: ${arg}`);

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
        parsed.browserPath = normalizePath(takeValue());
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
  return parsed;
}

// --- HTTP helpers (same shape as scripts/multi-human-e2e.mjs) ----------------

async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function request(pathname, { method = "GET", body, token } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, data: await readJson(res) };
}

const get = (pathname, token) => request(pathname, { token });
const post = (pathname, body, token) => request(pathname, { method: "POST", body: body ?? {}, token });
const del = (pathname, token) => request(pathname, { method: "DELETE", token });

async function bootstrap(token) {
  const result = await get("/api/bootstrap", token);
  return { result, data: result.data };
}

function roomOf(boot, id) {
  return boot?.rooms?.find((room) => room.id === id) ?? null;
}

function idsOf(boot) {
  return new Set((boot?.rooms ?? []).map((room) => room.id));
}

function hasMember(room, matrixId) {
  return Array.isArray(room?.memberIds) && room.memberIds.includes(matrixId);
}

function unreadOf(boot, roomId) {
  return roomOf(boot, roomId)?.unread ?? -1;
}

// Script agents may reply deterministically. Read assertions must see the
// settled room, not a moving target, so wait for no floor/queue and a stable
// message count before measuring unread.
async function waitForQuiet(token, roomId, roomPath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const boot = await bootstrap(token);
    const room = roomOf(boot.data, roomId);
    const history = await get(`${roomPath}/messages?limit=50`, token);
    const count = history.data?.messages?.length ?? 0;
    const busy = Boolean(room?.activity?.floor) || (room?.activity?.queued?.length ?? 0) > 0;
    if (!busy && count === lastCount) stable += 1;
    else stable = 0;
    lastCount = count;
    if (stable >= 2) return count;
    await delay(250);
  }
  return lastCount;
}

async function waitForUnread(token, roomId, predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  while (Date.now() < deadline) {
    const boot = await bootstrap(token);
    last = unreadOf(boot.data, roomId);
    if (predicate(last)) return last;
    await delay(250);
  }
  return last;
}

// --- Browser sessions --------------------------------------------------------

class BrowserSession {
  constructor(label, parsed, workDir, browserPath) {
    this.label = label;
    this.parsed = parsed;
    this.workDir = workDir;
    this.browserPath = browserPath;
    this.profileDir = null;
    this.browserStderr = "";
    this.loggedIn = false;
    this.requests = new Map();
    this.responses = new Map();
    this.state = { conn: null, browser: null, shotDir: null, screenshotFiles: [] };
  }

  async start() {
    this.profileDir = path.join(this.workDir, `profile-${this.label}`);
    this.state.shotDir = path.join(this.workDir, `screenshots-${this.label}`);
    fs.mkdirSync(this.profileDir, { recursive: true });
    fs.mkdirSync(this.state.shotDir, { recursive: true });

    const port = await freePort();
    this.state.browser = spawnBrowser(this.browserPath, port, this.profileDir, (chunk) => {
      this.browserStderr = (this.browserStderr + chunk).slice(-4000);
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`, STARTUP_TIMEOUT_MS);
    const target = await waitForPageTarget(port, STARTUP_TIMEOUT_MS);
    this.state.conn = await CdpConnection.connect(target.webSocketDebuggerUrl);
    const conn = this.state.conn;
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

    conn.on("Network.requestWillBeSent", ({ requestId, request: req }) => {
      this.requests.set(requestId, {
        requestId,
        method: req.method,
        url: req.url,
        at: Date.now(),
      });
    });
    conn.on("Network.responseReceived", ({ requestId, response }) => {
      const req = this.requests.get(requestId);
      if (!req) return;
      this.responses.set(requestId, {
        requestId,
        method: req.method,
        url: req.url,
        status: response.status,
        at: Date.now(),
      });
    });

    await conn.send("Page.navigate", { url: `${this.parsed.baseUrl}/` });
    await waitFor(
      conn,
      `document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(
        this.parsed.baseUrl,
      )})`,
      `${this.label} initial page load`,
      STARTUP_TIMEOUT_MS,
    );
    await waitFor(
      conn,
      `Boolean(document.querySelector('form.login-card')) || Boolean(document.querySelector('aside.sidebar'))`,
      `${this.label} login or app shell`,
      STARTUP_TIMEOUT_MS,
    );
    return this;
  }

  async waitForResponse(predicate, { after = 0 } = {}) {
    const deadline = Date.now() + this.parsed.timeoutMs;
    while (Date.now() < deadline) {
      const item = [...this.responses.values()]
        .filter((entry) => entry.at >= after && predicate(entry))
        .sort((a, b) => b.at - a.at)[0];
      if (item) return item;
      await delay(100);
    }
    return null;
  }

  async capture(name) {
    return capture(this.state, `${this.label}-${name}`);
  }

  async logoutViaPage() {
    if (!this.state.conn || !this.loggedIn) return false;
    try {
      const status = await evaluate(
        this.state.conn,
        `fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }).then((res) => res.status).catch(() => 0)`,
      );
      this.loggedIn = false;
      return status === 200;
    } catch {
      return false;
    }
  }

  async close() {
    const { conn, browser } = this.state;
    if (conn) {
      try {
        await conn.send("Browser.close");
      } catch {
        // browser may already be gone
      }
      conn.close();
    }
    if (browser && browser.exitCode === null) {
      const exited = await waitForExit(browser, 3000);
      if (!exited) {
        browser.kill();
        await waitForExit(browser, 2000);
      }
    }
    if (this.profileDir) {
      await delay(200);
      try {
        fs.rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
      } catch (err) {
        console.error(`WARN could not remove temp profile ${this.profileDir}: ${err.message}`);
      }
    }
    this.state.conn = null;
    this.state.browser = null;
  }
}

function spawnBrowser(browserPath, port, profileDir, onStderr) {
  const child = spawn(
    browserPath,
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
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  child.stderr.on("data", (chunk) => onStderr(chunk.toString()));
  child.once("error", (err) => onStderr(`\nspawn error: ${err.message}`));
  return child;
}

// --- UI helpers --------------------------------------------------------------

async function loginViaUi(session, { username, password }) {
  const conn = session.state.conn;
  const label = session.label;
  const startedAt = Date.now();

  await waitFor(
    conn,
    `document.readyState === 'complete' && Boolean(document.querySelector('form.login-card'))`,
    `${label} login form`,
    STARTUP_TIMEOUT_MS,
  );
  await focusSelector(conn, 'form.login-card input[autocomplete="username"]', `${label} username input`);
  await typeText(conn, username);
  await focusSelector(conn, 'form.login-card input[type="password"]', `${label} password input`);
  await typeText(conn, password);
  await waitFor(
    conn,
    `!document.querySelector('form.login-card button[type="submit"]')?.disabled`,
    `${label} login button enabled`,
  );
  await clickSelector(conn, 'form.login-card button[type="submit"]', `${label} login submit`);

  await waitFor(
    conn,
    `Boolean(document.querySelector('aside.sidebar')) || Boolean(document.querySelector('.login-error'))`,
    `${label} login result`,
    STARTUP_TIMEOUT_MS,
  );
  const loginError = await evaluate(conn, "document.querySelector('.login-error')?.textContent.trim() ?? ''");
  check(`${label} browser login succeeds`, !loginError, loginError || `user=${username}`);
  await waitFor(
    conn,
    `document.querySelector('.side-head p')?.textContent.includes('本地已连接')`,
    `${label} sidebar connected`,
  );

  const loginResponse = await session.waitForResponse(
    (item) => item.method === "POST" && pathnameOf(item.url) === "/api/auth/login",
    { after: startedAt },
  );
  check(
    `${label} POST /api/auth/login 200`,
    loginResponse?.status === 200,
    loginResponse ? String(loginResponse.status) : "no response observed",
  );
  const loginPayload = await readResponseJson(conn, loginResponse);
  check(
    `${label} session belongs to requested user`,
    loginPayload?.user?.username === username,
    loginPayload?.user?.username ?? "no payload",
  );

  const bootstrapResponse = await session.waitForResponse(
    (item) => item.method === "GET" && pathnameOf(item.url) === "/api/bootstrap",
    { after: startedAt },
  );
  check(
    `${label} GET /api/bootstrap 200`,
    bootstrapResponse?.status === 200,
    bootstrapResponse ? String(bootstrapResponse.status) : "no response observed",
  );
  const boot = await readResponseJson(conn, bootstrapResponse);
  check(
    `${label} bootstrap payload`,
    Boolean(boot) && Array.isArray(boot.rooms) && Array.isArray(boot.agents),
    boot ? `rooms=${boot.rooms?.length ?? "?"} agents=${boot.agents?.length ?? "?"}` : "no payload",
  );

  session.loggedIn = true;
  await session.capture("00-after-login.png");
  return boot;
}

function sidebarUnreadExpression(roomName) {
  return `(() => {
    const row = [...document.querySelectorAll('.sidebar .room-list .room-row')].find(
      (node) => node.querySelector('.room-name')?.textContent.trim() === ${JSON.stringify(roomName)}
    );
    if (!row) return -1;
    const badge = row.querySelector('.badge');
    return badge ? Number(badge.textContent.trim()) || 0 : 0;
  })()`;
}

async function waitForSidebarRoom(session, roomName) {
  await waitFor(
    session.state.conn,
    `[...document.querySelectorAll('.sidebar .room-list .room-name')].some(
      (el) => el.textContent.trim() === ${JSON.stringify(roomName)}
    )`,
    `${session.label} sidebar room ${roomName}`,
  );
}

async function openRoomRow(session, roomName, roomId) {
  const conn = session.state.conn;
  await waitForSidebarRoom(session, roomName);
  const rowTitles = await evaluate(
    conn,
    "[...document.querySelectorAll('.sidebar .room-list .room-row .room-name')].map((el) => el.textContent.trim())",
  );
  const index = rowTitles.indexOf(roomName);
  check(`${session.label} room row resolved`, index >= 0, `index=${index}`);
  const startedAt = Date.now();
  await clickNth(conn, ".sidebar .room-list .room-row button.room", index, `room ${roomName}`);
  await waitFor(
    conn,
    `decodeURIComponent(location.hash) === ${JSON.stringify(`#/room/${roomId}`)}`,
    `${session.label} room route`,
  );
  await waitFor(
    conn,
    "Boolean(document.querySelector('section.chat .chat-head h2'))",
    `${session.label} chat view`,
  );
  const header = await evaluate(
    conn,
    "document.querySelector('section.chat .chat-head h2')?.textContent.trim() ?? ''",
  );
  check(`${session.label} chat header matches room`, header === roomName, header);
  return startedAt;
}

async function memberCount(conn) {
  return evaluate(
    conn,
    `Number(document.querySelector('section.chat .chat-head .member-count')?.textContent.trim() || 0)`,
  );
}

async function waitForMemberCount(conn, expected) {
  await waitFor(
    conn,
    `Number(document.querySelector('section.chat .chat-head .member-count')?.textContent.trim() || 0) === ${expected}`,
    `member count ${expected}`,
  );
}

async function openInviteDialog(session) {
  const conn = session.state.conn;
  await clickSelector(
    conn,
    'section.chat .chat-head-right button[aria-label="邀请成员"]',
    `${session.label} invite trigger`,
  );
  await waitFor(
    conn,
    `Boolean(document.querySelector('.modal[aria-label="邀请成员"]'))`,
    `${session.label} invite dialog`,
  );
}

async function waitForHumanCandidate(session, username) {
  await waitFor(
    session.state.conn,
    `[...document.querySelectorAll('.modal[aria-label="邀请成员"] .invite-list label.check')].some(
      (label) => (label.querySelector('.check-sub')?.textContent ?? '').includes(${JSON.stringify(
        `@${username}`,
      )})
    )`,
    `${session.label} human candidate @${username}`,
  );
}

async function clickHumanCandidate(session, username) {
  const conn = session.state.conn;
  const rect = await rectFor(
    conn,
    `(() => {
      const label = [...document.querySelectorAll('.modal[aria-label="邀请成员"] .invite-list label.check')].find(
        (node) => (node.querySelector('.check-sub')?.textContent ?? '').includes(${JSON.stringify(
          `@${username}`,
        )})
      );
      return label?.querySelector('input[type="checkbox"]') ?? null;
    })()`,
  );
  await clickRect(conn, rect, `${session.label} human candidate @${username}`);
  await waitFor(
    conn,
    `(() => {
      const button = document.querySelector('.modal[aria-label="邀请成员"] button.primary.wide');
      return Boolean(button) && !button.disabled && button.textContent.includes('邀请 1');
    })()`,
    `${session.label} invite selection ready`,
  );
}

async function clickInviteSubmit(session) {
  const conn = session.state.conn;
  const startedAt = Date.now();
  await clickSelector(
    conn,
    '.modal[aria-label="邀请成员"] button.primary.wide',
    `${session.label} invite submit`,
  );
  const response = await session.waitForResponse(
    (item) => item.method === "POST" && /^\/api\/rooms\/[^/]+\/members$/.test(pathnameOf(item.url)),
    { after: startedAt },
  );
  check(
    `${session.label} POST room members 200`,
    response?.status === 200,
    response ? String(response.status) : "no response observed",
  );
  return { response, payload: await readResponseJson(conn, response) };
}

async function sendMessageViaUi(session, text) {
  const conn = session.state.conn;
  const startedAt = Date.now();
  await focusSelector(conn, 'section.chat textarea[name="message"]', `${session.label} composer`);
  await typeText(conn, text);
  await waitFor(
    conn,
    `!document.querySelector('section.chat button.send')?.disabled`,
    `${session.label} send button enabled`,
  );
  await pressEnter(conn);
  const response = await session.waitForResponse(
    (item) => item.method === "POST" && /^\/api\/rooms\/[^/]+\/messages$/.test(pathnameOf(item.url)),
    { after: startedAt },
  );
  check(
    `${session.label} POST room message 200`,
    response?.status === 200,
    response ? String(response.status) : "no response observed",
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll('section.chat .log .bubble')].some(
      (el) => el.textContent.includes(${JSON.stringify(text)})
    )`,
    `${session.label} sent bubble`,
  );
  return readResponseJson(conn, response);
}

async function waitForBubble(session, text) {
  await waitFor(
    session.state.conn,
    `[...document.querySelectorAll('section.chat .log .bubble')].some(
      (el) => el.textContent.includes(${JSON.stringify(text)})
    )`,
    `${session.label} bubble ${JSON.stringify(text)}`,
    20_000,
  );
}

async function clickRemoveHuman(session, username) {
  const conn = session.state.conn;
  const startedAt = Date.now();
  const rect = await rectFor(
    conn,
    `(() => {
      const row = [...document.querySelectorAll('.modal[aria-label="邀请成员"] .member-manage .member-row')].find(
        (node) => (node.querySelector('.check-sub')?.textContent ?? '').includes(${JSON.stringify(
          `@${username}`,
        )})
      );
      if (!row) return null;
      return [...row.querySelectorAll('button')].find((button) => button.textContent.trim() === '移除') ?? null;
    })()`,
  );
  await clickRect(conn, rect, `${session.label} remove @${username}`);
  const response = await session.waitForResponse(
    (item) => item.method === "DELETE" && /^\/api\/rooms\/[^/]+\/members\/.+$/.test(pathnameOf(item.url)),
    { after: startedAt },
  );
  check(
    `${session.label} DELETE room member 200`,
    response?.status === 200,
    response ? String(response.status) : "no response observed",
  );
  return readResponseJson(conn, response);
}

// --- Scenario ----------------------------------------------------------------

async function closeSessions(sessions) {
  for (const session of sessions) {
    await session.logoutViaPage().catch(() => {});
  }
  for (const session of sessions) {
    await session.close().catch((err) => console.error(`WARN close ${session.label}: ${err.message}`));
  }
}

async function verifyCleanup(ctx) {
  if (!ctx.adminToken) {
    safeCheck("cleanup skipped without an admin session", false);
    return;
  }

  if (ctx.roomId && !ctx.roomDeleted) {
    const result = await del(`/api/rooms/${encodeURIComponent(ctx.roomId)}`, ctx.adminToken).catch(
      () => null,
    );
    ctx.roomDeleted = result?.status === 200;
    console.log(
      `[cleanup] delete temporary room: ${ctx.roomDeleted ? "ok" : `failed (${result?.status ?? "network"})`}`,
    );
  }
  if (ctx.humanId && !ctx.userDeleted) {
    const result = await del(`/api/users/${encodeURIComponent(ctx.humanId)}`, ctx.adminToken).catch(
      () => null,
    );
    ctx.userDeleted = result?.status === 200;
    console.log(
      `[cleanup] delete temporary user: ${ctx.userDeleted ? "ok" : `failed (${result?.status ?? "network"})`}`,
    );
  }

  safeCheck("temporary room deleted", !ctx.roomId || ctx.roomDeleted);
  safeCheck("temporary user deleted", !ctx.humanId || ctx.userDeleted);

  if (ctx.roomId && ctx.roomDeleted) {
    const history = await get(`/api/rooms/${encodeURIComponent(ctx.roomId)}/messages`, ctx.adminToken);
    safeCheck("temporary room API returns 404", history.status === 404, `status=${history.status}`);
  }

  if (ctx.humanId) {
    const users = await get("/api/users", ctx.adminToken);
    const tempUser = users.data?.users?.find((user) => user.id === ctx.humanId) ?? null;
    safeCheck(
      "temporary user is soft-deleted (record retained)",
      tempUser?.status === "deleted",
      `status=${tempUser?.status ?? "missing"}`,
    );
  }

  const cleanedBoot = await bootstrap(ctx.adminToken);
  safeCheck("temporary room is gone from bootstrap", !ctx.roomId || !roomOf(cleanedBoot.data, ctx.roomId));
  const roomIdsAfter = idsOf(cleanedBoot.data);
  const missingBaseline = [...ctx.baselineRoomIds].filter((id) => !roomIdsAfter.has(id));
  safeCheck(
    "baseline pilot rooms are intact",
    missingBaseline.length === 0,
    `baseline=${ctx.baselineRoomIds.size} intact=${ctx.baselineRoomIds.size - missingBaseline.length}`,
  );
  const missingAgentRooms = [...ctx.baselineAgentRoomIds].filter(
    (id) => !roomOf(cleanedBoot.data, id)?.memberIds?.includes(ctx.agentId),
  );
  safeCheck(
    "test agent's baseline memberships are restored",
    missingAgentRooms.length === 0,
    `agent-rooms=${ctx.baselineAgentRoomIds.size} intact=${
      ctx.baselineAgentRoomIds.size - missingAgentRooms.length
    }`,
  );
  const leakedMembership = (cleanedBoot.data?.rooms ?? []).filter((room) =>
    hasMember(room, ctx.humanMatrixId),
  );
  safeCheck("temporary human is not a member of any room", leakedMembership.length === 0);

  if (ctx.humanToken && ctx.userDeleted) {
    const revoked = await get("/api/bootstrap", ctx.humanToken);
    safeCheck("temporary user sessions are revoked", revoked.status === 401, `status=${revoked.status}`);
  }

  await post("/api/auth/logout", {}, ctx.adminToken).catch(() => {});
}

async function runScenario(parsed, env) {
  total = 0;
  failed = 0;
  base = parsed.baseUrl;
  const adminUsername = String(env.AGENT_IM_ADMIN_USER ?? "").trim();
  const adminPassword = String(env.AGENT_IM_ADMIN_PASSWORD ?? "");
  const agentName = String(env.AGENT_IM_E2E_AGENT ?? "").trim();
  const suffix = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const humanUsername = `e2e-browser-${suffix}`;
  const humanPassword = randomBytes(18).toString("base64url");
  const humanDisplayName = `E2E Browser Human ${suffix}`;
  const roomName = `E2E browser multi-human ${suffix}`;
  const aText = `browser A message ${suffix}`;
  const bApiText = `browser B api message ${suffix}`;
  const bUiText = `browser B ui message ${suffix}`;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentim-browser-multi-human-"));
  const sessions = [];
  const ctx = {
    adminToken: null,
    adminMatrixId: null,
    agentId: null,
    humanId: null,
    humanMatrixId: null,
    humanToken: null,
    roomId: null,
    roomDeleted: false,
    userDeleted: false,
    baselineRoomIds: new Set(),
    baselineAgentRoomIds: new Set(),
  };

  try {
    const health = await get("/api/health");
    check(
      "app health",
      health.status === 200 && health.data?.ok === true && health.data?.running === true,
      `status=${health.status}`,
    );

    const config = await get("/api/auth/config");
    check(
      "auth enabled + registration open",
      config.status === 200 && config.data?.enabled === true && config.data?.registration?.mode === "open",
      `mode=${config.data?.registration?.mode ?? "?"}`,
    );
    if (config.data?.registration?.mode !== "open") {
      throw new Error("registration is not open; this E2E registers a temporary second human");
    }

    const adminLogin = await post("/api/auth/login", {
      username: adminUsername,
      password: adminPassword,
    });
    ctx.adminToken = adminLogin.data?.token ?? null;
    ctx.adminMatrixId = adminLogin.data?.user?.matrixId ?? adminLogin.data?.user?.id ?? null;
    check(
      "admin login",
      adminLogin.status === 200 && Boolean(ctx.adminToken) && Boolean(ctx.adminMatrixId),
      `status=${adminLogin.status}`,
    );
    if (!ctx.adminToken) {
      throw new Error("admin login failed; set AGENT_IM_ADMIN_USER/AGENT_IM_ADMIN_PASSWORD");
    }

    const adminBoot = await bootstrap(ctx.adminToken);
    check("admin bootstrap", adminBoot.result.status === 200 && Array.isArray(adminBoot.data?.rooms));
    const agent = adminBoot.data?.agents?.find((item) => item.name === agentName) ?? null;
    ctx.agentId = agent?.id ?? null;
    check(
      `test agent "${agentName}" is a script runtime`,
      Boolean(agent) && agent.runtime === "script",
      agent ? `runtime=${agent.runtime}` : "not found",
    );
    if (!ctx.agentId || agent.runtime !== "script") {
      throw new Error(
        `agent "${agentName}" must exist with runtime=script; refusing to trigger a real runtime`,
      );
    }
    for (const id of idsOf(adminBoot.data)) ctx.baselineRoomIds.add(id);
    for (const room of adminBoot.data?.rooms ?? []) {
      if (hasMember(room, ctx.agentId)) ctx.baselineAgentRoomIds.add(room.id);
    }
    console.log(
      `[baseline] rooms=${ctx.baselineRoomIds.size} agent-rooms=${ctx.baselineAgentRoomIds.size} agent=${agentName}`,
    );

    const registration = await post("/api/auth/register", {
      username: humanUsername,
      password: humanPassword,
      displayName: humanDisplayName,
    });
    ctx.humanToken = registration.data?.token ?? null;
    ctx.humanId = registration.data?.user?.id ?? null;
    ctx.humanMatrixId = registration.data?.user?.matrixId ?? null;
    check(
      "register temporary second human",
      registration.status === 200 &&
        Boolean(ctx.humanToken) &&
        Boolean(ctx.humanId) &&
        String(ctx.humanMatrixId ?? "").startsWith("@") &&
        ctx.humanMatrixId !== ctx.adminMatrixId,
      `status=${registration.status} role=${registration.data?.user?.role ?? "?"}`,
    );
    if (!ctx.humanToken || !ctx.humanId) {
      throw new Error(`registration failed: ${registration.data?.error ?? "no session"}`);
    }

    const createRoom = await post(
      "/api/rooms",
      { kind: "group", name: roomName, agentIds: [ctx.agentId] },
      ctx.adminToken,
    );
    ctx.roomId = createRoom.data?.room?.id ?? null;
    check(
      "admin creates temporary group room",
      createRoom.status === 200 &&
        Boolean(ctx.roomId) &&
        createRoom.data?.existing === false &&
        hasMember(createRoom.data.room, ctx.adminMatrixId) &&
        hasMember(createRoom.data.room, ctx.agentId),
      `status=${createRoom.status}`,
    );
    if (!ctx.roomId) throw new Error(`room creation failed: ${createRoom.data?.error ?? "no room id"}`);
    const roomPath = `/api/rooms/${encodeURIComponent(ctx.roomId)}`;

    const adminRoom = roomOf((await bootstrap(ctx.adminToken)).data, ctx.roomId);
    check("admin sees temporary room", Boolean(adminRoom));
    check("second human is not in the room before invite", !hasMember(adminRoom, ctx.humanMatrixId));
    const preBoot = await bootstrap(ctx.humanToken);
    check("second human does not see uninvited room", !roomOf(preBoot.data, ctx.roomId));
    const preRead = await get(`${roomPath}/messages`, ctx.humanToken);
    check("second human cannot read uninvited room", preRead.status === 404, `status=${preRead.status}`);

    const browserPath = findBrowser(parsed.browserPath);
    if (!browserPath) {
      throw new Error(
        parsed.browserPath
          ? `browser not found at ${parsed.browserPath}`
          : `no installed Edge/Chrome found; set AGENT_IM_BROWSER_PATH. Checked: ${browserCandidates().join(
              ", ",
            )}`,
      );
    }
    check("browser binary found", true, browserPath);

    // Browser A: admin login, open room, invite B.
    const sessionA = new BrowserSession("A", parsed, workDir, browserPath);
    sessions.push(sessionA);
    await sessionA.start();
    await loginViaUi(sessionA, { username: adminUsername, password: adminPassword });
    const aBoot = await bootstrap(ctx.adminToken);
    check("browser A sees temporary room", Boolean(roomOf(aBoot.data, ctx.roomId)));
    await openRoomRow(sessionA, roomName, ctx.roomId);
    await sessionA.capture("01-room-open.png");

    await openInviteDialog(sessionA);
    await waitForHumanCandidate(sessionA, humanUsername);
    await clickHumanCandidate(sessionA, humanUsername);
    const invite = await clickInviteSubmit(sessionA);
    check(
      "browser A invite adds the second human",
      Array.isArray(invite.payload?.addedHumans) &&
        invite.payload.addedHumans.includes(ctx.humanMatrixId) &&
        hasMember(invite.payload?.room, ctx.humanMatrixId),
      `added=${invite.payload?.addedHumans?.length ?? "?"}`,
    );
    await waitFor(
      sessionA.state.conn,
      `!document.querySelector('.modal[aria-label="邀请成员"]')`,
      "invite dialog closed",
    );
    await waitForMemberCount(sessionA.state.conn, 3);
    check("browser A member count includes B", (await memberCount(sessionA.state.conn)) === 3);

    const memberBoot = await bootstrap(ctx.humanToken);
    check(
      "second human sees invited room",
      Boolean(roomOf(memberBoot.data, ctx.roomId)) &&
        hasMember(roomOf(memberBoot.data, ctx.roomId), ctx.humanMatrixId),
    );

    await sendMessageViaUi(sessionA, aText);
    const settleA = await waitForQuiet(ctx.adminToken, ctx.roomId, roomPath);
    console.log(`[settle] messages after A send=${settleA}`);
    await sessionA.capture("02-a-message.png");

    // Browser B: login and observe the invited room/unread without opening it.
    const sessionB = new BrowserSession("B", parsed, workDir, browserPath);
    sessions.push(sessionB);
    await sessionB.start();
    const bBoot = await loginViaUi(sessionB, { username: humanUsername, password: humanPassword });
    const bMeName = await evaluate(
      sessionB.state.conn,
      `document.querySelector('.side-foot button.me .me-name')?.textContent.trim() ?? ''`,
    );
    check("browser B sidebar shows its own identity", bMeName === humanDisplayName, `name=${bMeName}`);
    await clickSelector(sessionB.state.conn, ".side-foot button.me", "B profile trigger");
    await waitFor(
      sessionB.state.conn,
      `Boolean(document.querySelector('.modal.profile-modal'))`,
      "B profile dialog",
    );
    const bProfileText = await evaluate(
      sessionB.state.conn,
      `document.querySelector('.modal.profile-modal')?.textContent ?? ''`,
    );
    check(
      "browser B profile is self, not another human",
      bProfileText.includes("我的资料") && !bProfileText.includes("其他人类成员"),
    );
    await clickSelector(
      sessionB.state.conn,
      '.modal.profile-modal button[aria-label="关闭"]',
      "B profile close",
    );
    const bRoom = roomOf(bBoot, ctx.roomId);
    check(
      "browser B sees invited room after login",
      Boolean(bRoom) &&
        hasMember(bRoom, ctx.humanMatrixId) &&
        hasMember(bRoom, ctx.adminMatrixId) &&
        hasMember(bRoom, ctx.agentId),
    );
    await waitForSidebarRoom(sessionB, roomName);
    await waitFor(sessionB.state.conn, `${sidebarUnreadExpression(roomName)} > 0`, "B unread badge");
    const bUnreadDom = await evaluate(sessionB.state.conn, sidebarUnreadExpression(roomName));
    check("browser B shows unread badge", bUnreadDom > 0, `unread=${bUnreadDom}`);
    await sessionB.capture("03-b-unread.png");

    // A moves out of the chat view so B's API message does not auto-read on A.
    await clickText(sessionA.state.conn, ".side-foot .foot-item", "设置", "settings nav");
    await waitFor(
      sessionA.state.conn,
      `location.hash === "#/settings" && Boolean(document.querySelector('.settings-section'))`,
      "browser A settings view",
    );

    const bSend = await post(`${roomPath}/messages`, { text: bApiText }, ctx.humanToken);
    check(
      "second human sends a message (API fixture)",
      bSend.status === 200 &&
        bSend.data?.message?.sender === ctx.humanMatrixId &&
        bSend.data?.message?.text === bApiText,
      `status=${bSend.status}`,
    );
    const settleB = await waitForQuiet(ctx.adminToken, ctx.roomId, roomPath);
    console.log(`[settle] messages after B API send=${settleB}`);

    const aUnreadBefore = await waitForUnread(ctx.adminToken, ctx.roomId, (value) => value >= 1);
    const bUnreadBefore = await waitForUnread(ctx.humanToken, ctx.roomId, (value) => value >= 1);
    check("A unread reflects B's message", aUnreadBefore >= 1, `unread=${aUnreadBefore}`);
    check("B unread is independent before A reads", bUnreadBefore >= 1, `unread=${bUnreadBefore}`);

    // A returns to the room: the UI read watermark fires.
    const aReturnAt = await openRoomRow(sessionA, roomName, ctx.roomId);
    const aRead = await sessionA.waitForResponse(
      (item) =>
        item.method === "POST" &&
        pathnameOf(item.url) === `/api/rooms/${encodeURIComponent(ctx.roomId)}/read`,
      { after: aReturnAt },
    );
    check(
      "browser A marks room read",
      aRead?.status === 200,
      aRead ? String(aRead.status) : "no response observed",
    );
    const aUnreadAfter = await waitForUnread(ctx.adminToken, ctx.roomId, (value) => value === 0);
    check("A unread cleared after UI read", aUnreadAfter === 0, `unread=${aUnreadAfter}`);
    const bUnreadAfterARead = await waitForUnread(
      ctx.humanToken,
      ctx.roomId,
      (value) => value === bUnreadBefore,
    );
    check(
      "A read does not clear B's unread",
      bUnreadAfterARead === bUnreadBefore,
      `before=${bUnreadBefore} after=${bUnreadAfterARead}`,
    );
    await waitFor(
      sessionB.state.conn,
      `${sidebarUnreadExpression(roomName)} === ${bUnreadBefore}`,
      "B unread badge unchanged",
    );
    const bUnreadDomAfterARead = await evaluate(sessionB.state.conn, sidebarUnreadExpression(roomName));
    check("B sidebar badge unchanged after A read", bUnreadDomAfterARead === bUnreadBefore);
    await sessionA.capture("04-a-read.png");

    // B opens the room: history renders and B's read watermark clears.
    const bOpenAt = await openRoomRow(sessionB, roomName, ctx.roomId);
    await waitForBubble(sessionB, aText);
    await waitForBubble(sessionB, bApiText);
    const bRead = await sessionB.waitForResponse(
      (item) =>
        item.method === "POST" &&
        pathnameOf(item.url) === `/api/rooms/${encodeURIComponent(ctx.roomId)}/read`,
      { after: bOpenAt },
    );
    check(
      "browser B marks room read",
      bRead?.status === 200,
      bRead ? String(bRead.status) : "no response observed",
    );
    const bUnreadAfter = await waitForUnread(ctx.humanToken, ctx.roomId, (value) => value === 0);
    check("B unread cleared after UI read", bUnreadAfter === 0, `unread=${bUnreadAfter}`);
    await waitFor(
      sessionB.state.conn,
      `${sidebarUnreadExpression(roomName)} === 0`,
      "B unread badge cleared",
    );
    const bUnreadDomCleared = await evaluate(sessionB.state.conn, sidebarUnreadExpression(roomName));
    check("B sidebar badge cleared", bUnreadDomCleared === 0);
    await sessionB.capture("05-b-read.png");

    const bUiSend = await sendMessageViaUi(sessionB, bUiText);
    check(
      "browser B message sender",
      bUiSend?.message?.sender === ctx.humanMatrixId,
      String(bUiSend?.message?.sender ?? "no payload"),
    );
    await waitForBubble(sessionA, bUiText);
    check("browser A renders B's UI message", true);
    await waitForQuiet(ctx.adminToken, ctx.roomId, roomPath);
    await sessionB.capture("06-b-message.png");

    // A removes B through the invite dialog.
    await openInviteDialog(sessionA);
    await waitFor(
      sessionA.state.conn,
      `[...document.querySelectorAll('.modal[aria-label="邀请成员"] .member-manage .member-row')].some(
        (row) => (row.querySelector('.check-sub')?.textContent ?? '').includes(${JSON.stringify(
          `@${humanUsername}`,
        )})
      )`,
      "B appears in current human members",
    );
    check("browser A sees B in the member list", true);
    const removePayload = await clickRemoveHuman(sessionA, humanUsername);
    check(
      "browser A removes B",
      removePayload?.removed === ctx.humanMatrixId && !hasMember(removePayload?.room, ctx.humanMatrixId),
      removePayload?.removed ?? "no payload",
    );
    await waitFor(
      sessionA.state.conn,
      `![...document.querySelectorAll('.modal[aria-label="邀请成员"] .member-manage .member-row')].some(
        (row) => (row.querySelector('.check-sub')?.textContent ?? '').includes(${JSON.stringify(
          `@${humanUsername}`,
        )})
      )`,
      "B removed from member list",
    );
    await waitForMemberCount(sessionA.state.conn, 2);
    check("browser A member count drops after removal", (await memberCount(sessionA.state.conn)) === 2);

    const aFinalBoot = await bootstrap(ctx.adminToken);
    const aFinalRoom = roomOf(aFinalBoot.data, ctx.roomId);
    check(
      "A sees membership change",
      Boolean(aFinalRoom) &&
        !hasMember(aFinalRoom, ctx.humanMatrixId) &&
        hasMember(aFinalRoom, ctx.adminMatrixId) &&
        hasMember(aFinalRoom, ctx.agentId),
      `memberIds=${aFinalRoom?.memberIds?.length ?? "?"}`,
    );
    await clickSelector(
      sessionA.state.conn,
      '.modal[aria-label="邀请成员"] button[aria-label="关闭"]',
      "close invite dialog",
    );
    await waitFor(
      sessionA.state.conn,
      `!document.querySelector('.modal[aria-label="邀请成员"]')`,
      "invite dialog closed after removal",
    );
    await sessionA.capture("07-a-removed.png");

    // B loses the room and all room API access.
    await waitFor(
      sessionB.state.conn,
      `![...document.querySelectorAll('.sidebar .room-list .room-name')].some(
        (el) => el.textContent.trim() === ${JSON.stringify(roomName)}
      )`,
      "B sidebar loses room",
      20_000,
    );
    check("browser B loses the room in the sidebar", true);
    const lostBoot = await bootstrap(ctx.humanToken);
    check("B bootstrap no longer lists the room", !roomOf(lostBoot.data, ctx.roomId));
    check("B session remains valid outside the room", lostBoot.result.status === 200);
    const lostRead = await get(`${roomPath}/messages`, ctx.humanToken);
    check("B cannot read the room", lostRead.status === 404, `status=${lostRead.status}`);
    const lostWrite = await post(`${roomPath}/messages`, { text: "should not be delivered" }, ctx.humanToken);
    check("B cannot write the room", lostWrite.status === 404, `status=${lostWrite.status}`);
    const lostReadMark = await post(`${roomPath}/read`, { ts: Date.now() }, ctx.humanToken);
    check("B cannot mark read", lostReadMark.status === 404, `status=${lostReadMark.status}`);
    const aHistory = await get(`${roomPath}/messages`, ctx.adminToken);
    check(
      "room history survives removal",
      aHistory.data?.messages?.some((message) => message.text === aText) === true &&
        aHistory.data?.messages?.some((message) => message.text === bUiText) === true,
    );
  } catch (err) {
    if (!err.checkFailure) {
      total += 1;
      failed += 1;
    }
    console.error(`ERROR ${err.message}`);
    for (const session of sessions) await session.capture("99-error.png").catch(() => {});
  } finally {
    await closeSessions(sessions);
    await verifyCleanup(ctx).catch((err) => {
      safeCheck(`cleanup verification failed: ${err.message}`, false);
    });
  }

  const screenshotFiles = sessions.flatMap((session) => session.state.screenshotFiles);
  if (screenshotFiles.length) {
    console.log("\nScreenshots:");
    for (const file of screenshotFiles) console.log(`  ${file}`);
  }
  console.log(
    `\nBROWSER MULTI-HUMAN ${failed === 0 ? "PASS" : `FAIL (${failed})`} — ${total - failed}/${total} checks passed; cleanup room=${
      ctx.roomDeleted ? "deleted" : "pending"
    } user=${ctx.userDeleted ? "deleted" : "pending"}`,
  );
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
  if (parsed.dryRun) {
    for (const step of SCENARIO_STEPS) log(`PASS ${step.name} (dry-run)`);
    log(`DRY RUN: ${SCENARIO_STEPS.length} browser multi-human steps validated; no browser launched`);
    return 0;
  }
  const missing = ["AGENT_IM_ADMIN_USER", "AGENT_IM_ADMIN_PASSWORD", "AGENT_IM_E2E_AGENT"].filter(
    (key) => !String(env[key] ?? "").trim(),
  );
  if (missing.length) {
    error(`FAIL missing required env: ${missing.join(", ")}`);
    return 2;
  }
  return runScenario(parsed, env);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
