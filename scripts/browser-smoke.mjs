// Real-browser smoke for the live app using an installed Edge/Chrome over CDP.
// No Playwright/Puppeteer dependency: Node's global WebSocket + fetch drive the
// browser, which runs headless with a fresh temporary profile.
//
//   node scripts/browser-smoke.mjs
//   AGENT_IM_BASE_URL=http://127.0.0.1:8790 node scripts/browser-smoke.mjs
//   AGENT_IM_BROWSER_PATH="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" node scripts/browser-smoke.mjs
//
// Scope: login/workbench/logout. By default it does not create or delete domain
// records; AGENT_IM_SMOKE_GOALS=1 opts into one temporary Goal lifecycle.
// It types the admin credentials, verifies the
// sidebar/bootstrap rendered, opens search and submits a query, then logs out.
// Passwords, cookies, tokens are never printed. Screenshots go to a temp dir;
// the temporary browser profile is removed afterwards.
//
// Env:
//   AGENT_IM_ADMIN_USER, AGENT_IM_ADMIN_PASSWORD  admin credentials (required)
//   AGENT_IM_SMOKE_SEARCH                         search term (default: smoke)
//   AGENT_IM_SMOKE_GOALS=1                        opt in to create/checkpoint/delete a temporary Goal

import "../engine/src/config.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const baseUrl = (process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
if (!adminUser || !adminPassword) {
  console.error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required");
  process.exit(2);
}
const searchTerm = process.env.AGENT_IM_SMOKE_SEARCH ?? "smoke";
const smokeGoals = process.env.AGENT_IM_SMOKE_GOALS === "1";
const startupTimeoutMs = 30_000;
const stepTimeoutMs = 15_000;

let total = 0;
let failed = 0;
let conn = null;
let browser = null;
let workDir = null;
let profileDir = null;
let shotDir = null;
let browserPath = null;
let browserStderr = "";
const screenshotFiles = [];

function check(name, ok, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function findBrowser() {
  return browserCandidates().find((candidate) => fs.existsSync(candidate)) ?? null;
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await fetchJson(url);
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
      targets = await fetchJson(`http://127.0.0.1:${port}/json/list`);
    } catch {
      // browser still starting
    }
    const pages = (Array.isArray(targets) ? targets : []).filter((item) => item.type === "page");
    const target =
      pages.find((item) => item.url === "about:blank") ??
      pages.find((item) => item.url.startsWith(baseUrl)) ??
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

async function waitFor(conn, expression, description, timeoutMs = stepTimeoutMs) {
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

async function pressEscape(conn) {
  const key = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await conn.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
  await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

async function capture(conn, name) {
  try {
    const result = await conn.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(shotDir, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    screenshotFiles.push(file);
    return file;
  } catch (err) {
    console.error(`WARN screenshot ${name} failed: ${err.message}`);
    return null;
  }
}

async function readResponseJson(conn, item) {
  if (!item) return null;
  try {
    const body = await conn.send("Network.getResponseBody", { requestId: item.requestId });
    const text = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

try {
  const health = await waitForJson(`${baseUrl}/api/health`, stepTimeoutMs);
  check(
    "app health",
    health.ok === true && health.running === true,
    `ok=${health.ok} running=${health.running} killed=${health.killed}`,
  );
  const authConfig = await waitForJson(`${baseUrl}/api/auth/config`, stepTimeoutMs);
  check("auth enabled", authConfig.enabled === true, `registration=${authConfig.registration?.mode ?? "?"}`);
  if (authConfig.enabled !== true) {
    throw new Error("auth is disabled on this app; this smoke tests the login/logout flow");
  }

  browserPath = findBrowser();
  if (!browserPath) {
    throw new Error(
      `no installed Edge/Chrome found; set AGENT_IM_BROWSER_PATH. Checked: ${browserCandidates().join(", ")}`,
    );
  }
  check("browser binary found", true, browserPath);

  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentim-browser-smoke-"));
  profileDir = path.join(workDir, "profile");
  shotDir = path.join(workDir, "screenshots");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(shotDir, { recursive: true });

  const port = await freePort();
  browser = spawn(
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
  browser.stderr.on("data", (chunk) => {
    browserStderr = (browserStderr + chunk.toString()).slice(-4000);
  });
  browser.once("error", (err) => {
    browserStderr = `${browserStderr}\nspawn error: ${err.message}`.slice(-4000);
  });

  let version;
  try {
    version = await waitForJson(`http://127.0.0.1:${port}/json/version`, startupTimeoutMs);
  } catch (err) {
    throw new Error(`${err.message}${browserStderr ? `\nbrowser stderr:\n${browserStderr}` : ""}`);
  }
  check("CDP browser started", Boolean(version.webSocketDebuggerUrl), version.Browser ?? "unknown");

  const target = await waitForPageTarget(port, startupTimeoutMs);
  conn = await CdpConnection.connect(target.webSocketDebuggerUrl);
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

  const requests = new Map();
  const responses = new Map();
  conn.on("Network.requestWillBeSent", ({ requestId, request }) => {
    requests.set(requestId, { method: request.method, url: request.url });
  });
  conn.on("Network.responseReceived", ({ requestId, response }) => {
    const request = requests.get(requestId);
    if (!request) return;
    responses.set(request.url, {
      requestId,
      method: request.method,
      url: request.url,
      status: response.status,
    });
  });

  const responseByPath = (pathname) => {
    let found = null;
    for (const item of responses.values()) {
      try {
        if (new URL(item.url).pathname === pathname) found = item;
      } catch {
        // ignore malformed URLs
      }
    }
    return found;
  };
  const waitForResponse = async (pathname, timeoutMs = stepTimeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const item = responseByPath(pathname);
      if (item) return item;
      await delay(100);
    }
    return null;
  };

  await conn.send("Page.navigate", { url: `${baseUrl}/` });
  await waitFor(
    conn,
    `document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(baseUrl)})`,
    "initial page load",
    startupTimeoutMs,
  );
  await waitFor(conn, "Boolean(document.querySelector('form.login-card'))", "login form");

  const title = await evaluate(
    conn,
    "document.querySelector('form.login-card h1')?.textContent.trim() ?? ''",
  );
  check("login page rendered", true, await evaluate(conn, "location.href"));
  check("login page title", title === "Agent IM", JSON.stringify(title));
  const fieldLabels = await evaluate(
    conn,
    "[...document.querySelectorAll('form.login-card label span')].map((el) => el.textContent.trim())",
  );
  check(
    "login fields",
    fieldLabels.includes("用户名") && fieldLabels.includes("密码"),
    fieldLabels.join("、"),
  );
  await capture(conn, "01-login.png");

  await focusSelector(conn, 'form.login-card input[autocomplete="username"]', "username input");
  await typeText(conn, adminUser);
  await focusSelector(conn, 'form.login-card input[type="password"]', "password input");
  await typeText(conn, adminPassword);
  await waitFor(
    conn,
    `!document.querySelector('form.login-card button[type="submit"]')?.disabled`,
    "login button enabled",
  );
  const loginLabel = await evaluate(
    conn,
    `document.querySelector('form.login-card button[type="submit"]')?.textContent.trim() ?? ''`,
  );
  check("login button ready", loginLabel === "登录", loginLabel);
  await clickSelector(conn, 'form.login-card button[type="submit"]', "login submit");

  await waitFor(
    conn,
    "Boolean(document.querySelector('aside.sidebar')) || Boolean(document.querySelector('.login-error'))",
    "login result",
    startupTimeoutMs,
  );
  const loginError = await evaluate(conn, "document.querySelector('.login-error')?.textContent.trim() ?? ''");
  if (loginError) throw new Error(`login failed: ${loginError}`);
  check("login succeeded", true);
  const loginResponse = await waitForResponse("/api/auth/login");
  check(
    "POST /api/auth/login 200",
    loginResponse?.status === 200,
    loginResponse ? `${loginResponse.method} ${loginResponse.status}` : "no response observed",
  );

  await waitFor(
    conn,
    "document.querySelector('.side-head p')?.textContent.includes('本地已连接')",
    "sidebar connected",
  );
  check("sidebar connected (bootstrap loaded)", true);
  const humanName = await evaluate(
    conn,
    "document.querySelector('.sidebar .me-name')?.textContent.trim() ?? ''",
  );
  const roomRows = await evaluate(conn, "document.querySelectorAll('.sidebar .room-list .room-row').length");
  const bootstrapResponse = await waitForResponse("/api/bootstrap");
  check(
    "GET /api/bootstrap 200",
    bootstrapResponse?.status === 200,
    bootstrapResponse ? String(bootstrapResponse.status) : "no response observed",
  );
  const bootstrap = await readResponseJson(conn, bootstrapResponse);
  if (!bootstrap) {
    check("bootstrap payload readable", false);
  } else {
    check(
      "bootstrap payload",
      Boolean(bootstrap.human?.id) && Array.isArray(bootstrap.rooms) && Array.isArray(bootstrap.agents),
      `human=${bootstrap.human?.username ?? "?"} rooms=${bootstrap.rooms?.length} agents=${bootstrap.agents?.length}`,
    );
    const expectedHuman = bootstrap.human?.displayName ?? "…";
    check(
      "bootstrap human rendered",
      humanName === expectedHuman && expectedHuman !== "…",
      `sidebar=${JSON.stringify(humanName)} payload=${JSON.stringify(expectedHuman)}`,
    );
    check(
      "bootstrap rooms rendered",
      roomRows === (bootstrap.rooms?.length ?? 0),
      `${roomRows} rows / ${bootstrap.rooms?.length ?? 0} rooms`,
    );
  }
  await capture(conn, "02-bootstrap.png");

  await waitFor(conn, "Boolean(document.querySelector('.workbench'))", "workbench rendered");
  await waitForResponse("/api/tasks");
  await delay(150);
  const workbenchColumns = await evaluate(
    conn,
    "[...document.querySelectorAll('.workbench-col h3')].map((el) => el.textContent.trim())",
  );
  check(
    "workbench is the default home",
    workbenchColumns.includes("工作图") && workbenchColumns.some((name) => name.startsWith("需要我")),
    workbenchColumns.join("、"),
  );
  const graphRows = await evaluate(conn, "document.querySelectorAll('.workbench-graph-row').length");
  const graphEmpty = await evaluate(
    conn,
    "document.querySelector('.workbench-graph')?.textContent.includes('还没有工作项') ?? false",
  );
  check("workbench graph rendered", graphRows > 0 || graphEmpty, `${graphRows} rows`);
  if (graphRows > 0) {
    await clickSelector(conn, ".workbench-graph-row", "first work item");
    await waitFor(conn, "Boolean(document.querySelector('.workbench-item-panel'))", "item cockpit");
    check("workbench cockpit rendered", true);
  }
  await capture(conn, "02b-workbench.png");

  await clickText(conn, "button", "新建工作项", "new work item");
  await waitFor(conn, "Boolean(document.querySelector('.modal'))", "new work item modal");
  const workItemLabels = await evaluate(
    conn,
    "[...document.querySelectorAll('.modal .field > span, .modal .field-row .field > span')].map((el) => el.textContent.trim())",
  );
  check(
    "new work item fields",
    workItemLabels.includes("任务标题") &&
      workItemLabels.includes("验收标准") &&
      workItemLabels.includes("工作区"),
    workItemLabels.join("、"),
  );
  const workspaceKinds = await evaluate(
    conn,
    "[...document.querySelectorAll('input[name=\"workspaceKind\"]')].map((el) => el.value)",
  );
  check(
    "workspace kinds",
    workspaceKinds.includes("folder") && workspaceKinds.includes("git") && workspaceKinds.includes("orca"),
    workspaceKinds.join("、"),
  );
  await capture(conn, "02c-new-work-item.png");
  await clickSelector(conn, '.modal-head button[aria-label="关闭"]', "close work item modal");
  await waitFor(conn, "!document.querySelector('.modal')", "modal closed");

  if (smokeGoals) {
    const goalTitle = `Goal browser smoke ${Date.now()}`;
    await clickSelector(conn, ".workbench-tabs button:nth-child(2)", "goals tab");
    await waitFor(conn, "Boolean(document.querySelector('.goals-view'))", "goals view");
    await clickText(conn, ".goals-list-head button", "新建目标", "new goal");
    await waitFor(conn, "Boolean(document.querySelector('.goal-create-form'))", "goal form");
    await clickSelector(conn, 'input[name="goalTitle"]', "goal title");
    await typeText(conn, goalTitle);
    await clickSelector(conn, 'textarea[name="goalAcceptance"]', "goal acceptance");
    await typeText(conn, "Verified in the browser");
    await clickText(conn, ".goal-create-form button", "创建目标", "create goal");
    await waitFor(
      conn,
      `document.querySelector('.goal-list-item')?.textContent.includes(${JSON.stringify(goalTitle)}) ?? false`,
      "goal created",
    );
    check("goal created in workbench", true);
    await clickSelector(conn, ".goal-checkpoint-form input", "goal checkpoint");
    await typeText(conn, "browser checkpoint");
    await clickText(conn, ".goal-checkpoint-form button", "添加", "add goal checkpoint");
    await waitFor(
      conn,
      "document.querySelector('.goal-timeline')?.textContent.includes('browser checkpoint') ?? false",
      "goal checkpoint rendered",
    );
    check("goal checkpoint rendered", true);
    await clickText(conn, ".goal-detail-head button", "新建关联任务", "goal task");
    await waitFor(conn, "Boolean(document.querySelector('.modal'))", "goal task modal");
    const selectedGoal = await evaluate(
      conn,
      `document.querySelector('select[name="goalId"]')?.selectedOptions?.[0]?.textContent ?? ''`,
    );
    check("task modal preselects goal", selectedGoal.includes(goalTitle), selectedGoal);
    await clickSelector(conn, '.modal-head button[aria-label="关闭"]', "close goal task modal");
    await waitFor(conn, "!document.querySelector('.modal')", "goal task modal closed");
    await evaluate(conn, "window.confirm = () => true");
    await clickText(conn, ".goal-actions button", "删除", "delete goal");
    await waitFor(
      conn,
      `!(document.querySelector('.goals-list')?.textContent.includes(${JSON.stringify(goalTitle)}) ?? false)`,
      "goal deleted",
    );
    check("goal deleted from workbench", true);
  }

  await evaluate(conn, "location.hash = '#/chat'");
  await waitFor(conn, "location.hash === '#/chat' && !document.querySelector('.workbench')", "chat route");
  check("chat route leaves the workbench", true);
  await evaluate(conn, "location.hash = '#/workbench'");
  await waitFor(conn, "Boolean(document.querySelector('.workbench'))", "workbench restored");

  const roomOpened = await evaluate(
    conn,
    `(() => {
      const row = [...document.querySelectorAll('.room-row .room')].find((el) =>
        el.textContent.includes('批量评审')
      );
      if (!row) return false;
      row.click();
      return true;
    })()`,
  );
  if (roomOpened) {
    await waitFor(conn, "Boolean(document.querySelector('.chat'))", "chat view");
    await waitFor(conn, "document.querySelectorAll('.bubble').length > 0", "room messages");
    const taskCards = await evaluate(conn, "document.querySelectorAll('.chat-task-card').length");
    check("chat task card rendered", taskCards > 0, `${taskCards} cards`);
    const imageCount = await evaluate(conn, "document.querySelectorAll('.media-open').length");
    if (imageCount > 0) {
      await clickSelector(conn, ".media-open", "image thumbnail");
      await waitFor(conn, "Boolean(document.querySelector('.image-lightbox img'))", "image lightbox");
      check("image lightbox opened", true, `${imageCount} image message(s)`);
      await pressEscape(conn);
      await waitFor(conn, "!document.querySelector('.image-lightbox')", "image lightbox closed");
      check("image lightbox closes with Escape", true);
    }
    const reactionPickerAvailable = await evaluate(
      conn,
      `(() => {
        const rows = [...document.querySelectorAll('.msg-row')].filter((row) =>
          row.querySelector('.msg-meta .emoji-picker-anchor .reply-action')
        );
        if (!rows.length) return false;
        rows.sort((a, b) => {
          const aLength = a.querySelector('.bubble')?.textContent.trim().length ?? Number.MAX_SAFE_INTEGER;
          const bLength = b.querySelector('.bubble')?.textContent.trim().length ?? Number.MAX_SAFE_INTEGER;
          return aLength - bLength;
        });
        for (const row of document.querySelectorAll('[data-smoke-reaction-row]')) {
          row.removeAttribute('data-smoke-reaction-row');
        }
        rows[0].setAttribute('data-smoke-reaction-row', 'short');
        return true;
      })()`,
    );
    if (reactionPickerAvailable) {
      await clickSelector(
        conn,
        '[data-smoke-reaction-row="short"] .msg-meta .emoji-picker-anchor .reply-action',
        "short message reaction picker",
      );
      await waitFor(conn, "Boolean(document.querySelector('.reaction-emoji-picker'))", "reaction picker");
      check("message reaction picker opened", true);
      const reactionPickerVisibility = await evaluate(
        conn,
        `(() => {
          const buttons = [...document.querySelectorAll('.reaction-emoji-picker .emoji-grid button')];
          const failures = [];
          for (const button of buttons) {
            const rect = button.getBoundingClientRect();
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;
            const hit = document.elementFromPoint(x, y);
            const inViewport =
              rect.width > 0 &&
              rect.height > 0 &&
              rect.left >= 0 &&
              rect.top >= 0 &&
              rect.right <= window.innerWidth &&
              rect.bottom <= window.innerHeight;
            const clickable = hit === button || button.contains(hit);
            if (!inViewport || !clickable) {
              failures.push({
                label: button.getAttribute('aria-label'),
                inViewport,
                clickable,
                hit: hit?.tagName ?? null,
              });
            }
          }
          return { count: buttons.length, failures };
        })()`,
      );
      check(
        "all 24 reaction emojis are visible and clickable",
        reactionPickerVisibility.count === 24 && reactionPickerVisibility.failures.length === 0,
        `${reactionPickerVisibility.count} buttons; ${JSON.stringify(reactionPickerVisibility.failures)}`,
      );
      await pressEscape(conn);
      await waitFor(conn, "!document.querySelector('.reaction-emoji-picker')", "reaction picker closed");
    }
    await clickSelector(conn, ".input-emoji-anchor .attach", "input emoji picker");
    await waitFor(conn, "Boolean(document.querySelector('.input-emoji-picker'))", "input emoji picker");
    check("input emoji picker opened", true);
    await clickSelector(conn, '[aria-label="插入表情 👍"]', "input emoji choice");
    await waitFor(
      conn,
      "document.querySelector('textarea[name=\"message\"]')?.value.includes('👍') ?? false",
      "emoji inserted into draft",
    );
    check("input emoji inserted without sending", true);
    await evaluate(conn, "location.hash = '#/workbench'");
    await waitFor(conn, "Boolean(document.querySelector('.workbench'))", "workbench after chat");
  }

  await focusSelector(conn, 'input[name="room-search"]', "sidebar search");
  await typeText(conn, searchTerm);
  await pressEnter(conn);
  await waitFor(conn, `location.hash.startsWith("#/search?q=")`, "search route");
  check("search opened", true, await evaluate(conn, "location.hash"));
  await waitFor(conn, "Boolean(document.querySelector('.search-view'))", "search view");
  const searchValue = await evaluate(
    conn,
    `document.querySelector('input[name="message-search"]')?.value ?? ''`,
  );
  check("search input carries query", searchValue === searchTerm, JSON.stringify(searchValue));
  await waitFor(
    conn,
    `Boolean(document.querySelector('.search-view .form-error')) ||
      (!document.querySelector('.search-view')?.textContent.includes('搜索中…') &&
       (document.querySelectorAll('.search-result').length > 0 ||
        document.querySelector('.search-view')?.textContent.includes('没有找到包含')))`,
    "search results settled",
  );
  const searchError = await evaluate(
    conn,
    "document.querySelector('.search-view .form-error')?.textContent.trim() ?? ''",
  );
  check("search rendered without error", !searchError, searchError);
  const resultCount = await evaluate(conn, "document.querySelectorAll('.search-result').length");
  const emptyState = await evaluate(
    conn,
    "document.querySelector('.search-view')?.textContent.includes('没有找到包含') ?? false",
  );
  const searchStates = await evaluate(
    conn,
    "[...document.querySelectorAll('.search-state')].map((el) => el.textContent.trim())",
  );
  const summary = searchStates.find((line) => line.includes("服务端命中")) ?? "";
  check(
    "search results UI",
    resultCount > 0 || emptyState,
    resultCount > 0 ? `${resultCount} result cards` : "empty state rendered",
  );
  check("search summary rendered", summary.includes("服务端命中"), summary || "missing 服务端命中");
  if (resultCount > 0) {
    const resultTexts = await evaluate(
      conn,
      "[...document.querySelectorAll('.search-result .search-text')].map((el) => el.textContent)",
    );
    const containsTerm = resultTexts.some((text) => text.toLowerCase().includes(searchTerm.toLowerCase()));
    const hitCount = await evaluate(
      conn,
      "document.querySelectorAll('.search-result mark.search-hit').length",
    );
    check(
      "search highlight rendered",
      !containsTerm || hitCount > 0,
      `${hitCount} marks / ${resultCount} cards`,
    );
  }
  const searchResponse = await waitForResponse("/api/search");
  check(
    "GET /api/search 200",
    searchResponse?.status === 200,
    searchResponse ? String(searchResponse.status) : "no response observed",
  );
  const searchPayload = await readResponseJson(conn, searchResponse);
  if (searchPayload) {
    check(
      "search payload matches UI",
      resultCount === (searchPayload.results?.length ?? -1),
      `ui=${resultCount} payload=${searchPayload.results?.length ?? "?"} total=${searchPayload.total ?? "?"} source=${searchPayload.source ?? "?"}`,
    );
    check("search summary counts", summary.includes(`已显示 ${resultCount} 条`), summary);
  }
  await capture(conn, "03-search.png");

  await clickText(conn, ".side-foot .foot-item", "设置", "settings nav");
  await waitFor(
    conn,
    `location.hash === "#/settings" && Boolean(document.querySelector('.settings-section'))`,
    "settings view",
  );
  await waitFor(
    conn,
    `[...document.querySelectorAll('.settings-section h3')].some((el) => el.textContent.trim() === '账号安全')`,
    "account security section",
  );
  check("settings account security rendered", true);
  // Logout moved from Settings to the signed-in profile modal (OPS-13).
  await clickSelector(conn, ".side-foot .me", "profile button");
  await waitFor(conn, `Boolean(document.querySelector('.modal .profile-actions'))`, "profile modal actions");
  await clickText(conn, ".profile-actions button", "退出登录", "logout button");
  await waitFor(conn, "Boolean(document.querySelector('form.login-card'))", "login page after logout");
  check("logout returned to login", true);
  const logoutResponse = await waitForResponse("/api/auth/logout");
  check(
    "POST /api/auth/logout 200",
    logoutResponse?.status === 200,
    logoutResponse ? String(logoutResponse.status) : "no response observed",
  );
  await capture(conn, "04-logout.png");

  const timeOrigin = await evaluate(conn, "performance.timeOrigin");
  await conn.send("Page.reload", { ignoreCache: true });
  await waitFor(
    conn,
    `performance.timeOrigin !== ${timeOrigin} && document.readyState === 'complete'`,
    "reload after logout",
    startupTimeoutMs,
  );
  await waitFor(
    conn,
    "Boolean(document.querySelector('form.login-card'))",
    "login page after logout reload",
    startupTimeoutMs,
  );
  check("session cleared after reload", true);

  console.log("");
  console.log(`Browser: ${version.Browser ?? "unknown"} (${path.basename(browserPath)}, headless via CDP)`);
  console.log(`Search term: ${searchTerm}; results: ${resultCount}`);
  if (bootstrap) {
    console.log(
      `Bootstrap: rooms=${bootstrap.rooms?.length ?? "?"} agents=${bootstrap.agents?.length ?? "?"}`,
    );
  }
} catch (err) {
  failed += 1;
  console.error(`ERROR ${err.message}`);
  if (conn) await capture(conn, "99-error.png");
} finally {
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
  if (profileDir) {
    await delay(200);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch (err) {
      console.error(`WARN could not remove temp profile ${profileDir}: ${err.message}`);
    }
  }
  if (shotDir && screenshotFiles.length) {
    console.log(`Screenshots: ${shotDir}`);
    for (const file of screenshotFiles) console.log(`  ${file}`);
  }
}

console.log(`\n${failed === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failed})`} — ${total} checks`);
process.exit(failed === 0 ? 0 : 1);
