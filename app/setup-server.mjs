// Minimal first-run HTTP server. Started by app/server.mjs when auth is
// enabled and no state.json exists yet. Serves the web UI plus /api/setup/*
// so a human can choose the host master username, display name and password.
// After a successful POST /api/setup it starts the normal server process and
// stays alive as its supervisor.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { AuthStore, sessionCookie } from "./auth.mjs";
import { initializeInstance, validateSetupInput } from "./setup-instance.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function readJsonBody(req, limit = 32 * 1024) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolveBody(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function tomlSection(text, section) {
  const start = text.indexOf(`[${section}]`);
  if (start < 0) return "";
  const rest = text.slice(start + section.length + 2);
  const next = rest.search(/^\s*\[/m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

function tomlString(block, key) {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m").exec(block);
  return match ? match[1].replace(/\\"/g, '"') : "";
}

export function resolveSetupTarget(dataDir, env = process.env) {
  let homeserver = String(env.AGENT_IM_HOMESERVER ?? "").trim();
  let serverName = String(env.AGENT_IM_SERVER_NAME ?? "").trim();
  let registrationToken = String(env.AGENT_IM_REGISTRATION_TOKEN ?? "").trim();
  try {
    const runtime = JSON.parse(readFileSync(join(dataDir, "matrix-runtime.json"), "utf8"));
    if (!homeserver && runtime?.matrixPort) homeserver = `http://127.0.0.1:${runtime.matrixPort}`;
    if (!serverName && runtime?.serverName) serverName = String(runtime.serverName);
    if (!registrationToken && runtime?.registrationToken)
      registrationToken = String(runtime.registrationToken);
  } catch {
    // no launcher runtime file (e.g. local dev instance)
  }
  if (!homeserver || !serverName || !registrationToken) {
    try {
      const toml = readFileSync(join(dataDir, "federation", "tuwunel.toml"), "utf8");
      const global = tomlSection(toml, "global");
      if (!serverName) serverName = tomlString(global, "server_name");
      if (!registrationToken)
        registrationToken = tomlString(tomlSection(toml, "global.registration"), "token");
    } catch {
      // no federation config
    }
  }
  return {
    homeserver: homeserver || "http://127.0.0.1:8008",
    serverName: serverName || "localhost",
    registrationToken,
  };
}

function defaultDisplayName() {
  try {
    const username = userInfo().username;
    if (username) return String(username).slice(0, 64);
  } catch {
    // fall through
  }
  return "master";
}

export function runSetupServer({ dataDir, port, hostName, webDist, log = console.log } = {}) {
  const target = resolveSetupTarget(dataDir);
  const defaults = {
    defaultUsername: "master",
    defaultDisplayName: defaultDisplayName(),
    serverName: target.serverName,
    homeserver: target.homeserver,
  };
  const webRoot = resolve(webDist);
  let settingUp = false;
  let completed = false;
  let spawnChild = null;

  async function serveStatic(res, pathname) {
    let rel = pathname;
    if (rel === "/") rel = "/index.html";
    try {
      rel = decodeURIComponent(rel);
    } catch {
      res.writeHead(400);
      res.end("bad path");
      return;
    }
    const targetPath = resolve(webRoot, `.${rel}`);
    if (targetPath !== webRoot && !targetPath.startsWith(`${webRoot}${sep}`)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    try {
      const data = await readFile(targetPath);
      res.writeHead(200, {
        "Content-Type": MIME[extname(targetPath).toLowerCase()] ?? "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(data);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;
    try {
      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, running: true, setupRequired: !completed });
      }
      if (req.method === "GET" && pathname === "/api/auth/me") {
        return sendJson(res, 200, { enabled: true, user: null, setupRequired: true });
      }
      if (req.method === "GET" && pathname === "/api/auth/config") {
        return sendJson(res, 200, {
          enabled: true,
          registration: { mode: "closed", requiresInvite: false },
          setupRequired: true,
        });
      }
      if (req.method === "GET" && pathname === "/api/setup/status") {
        return sendJson(res, 200, { required: true, ...defaults });
      }
      if (req.method === "POST" && pathname === "/api/setup") {
        if (completed) {
          return sendJson(res, 409, {
            error: "instance is already initialized",
            code: "setup_already_completed",
          });
        }
        if (settingUp) {
          return sendJson(res, 409, { error: "setup is already in progress", code: "setup_in_progress" });
        }
        settingUp = true;
        try {
          const body = await readJsonBody(req);
          const input = validateSetupInput(body ?? {});
          await initializeInstance({
            out: dataDir,
            homeserver: target.homeserver,
            serverName: target.serverName,
            registrationToken: target.registrationToken,
            username: input.username,
            displayName: input.displayName,
            password: input.password,
          });
          const auth = new AuthStore({ dataDir });
          const session = auth.login(input.username, input.password, {
            userAgent: req.headers["user-agent"],
            ip: req.socket.remoteAddress,
          });
          completed = true;
          settingUp = false;
          if (session) {
            res.setHeader(
              "Set-Cookie",
              sessionCookie(session.token, {
                maxAgeSeconds: auth.cookieMaxAgeSeconds,
                secure: false,
              }),
            );
          }
          log(`[setup] host master created: ${input.username}`);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, user: session?.user ?? null }));
          res.once("finish", () => {
            // Close the setup listener, then hand the port to the normal server.
            server.close(() => {});
            server.closeAllConnections?.();
            setTimeout(() => spawnChild?.(), 150);
          });
          return;
        } catch (err) {
          settingUp = false;
          const status = Number.isInteger(err?.status) ? err.status : 400;
          log(`[setup] failed: ${err?.message ?? err}`);
          return sendJson(res, status, {
            error: err?.message ?? String(err),
            ...(err?.code ? { code: err.code } : {}),
          });
        }
      }
      if (pathname.startsWith("/api/")) {
        return sendJson(res, 404, { error: "not found" });
      }
      if (req.method === "GET" || req.method === "HEAD") return await serveStatic(res, pathname);
      res.writeHead(405);
      res.end("method not allowed");
    } catch (err) {
      log(`[setup] request error: ${err?.message ?? err}`);
      sendJson(res, 500, { error: "setup server error" });
    }
  });

  return new Promise((resolveRun, rejectRun) => {
    spawnChild = () => {
      const child = spawn(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
        cwd: process.cwd(),
        stdio: "inherit",
        env: { ...process.env, AGENT_IM_SETUP_DONE: "1" },
      });
      const forward = (signal) => {
        try {
          child.kill(signal);
        } catch {
          // ignore
        }
      };
      process.on("SIGINT", () => forward("SIGINT"));
      process.on("SIGTERM", () => forward("SIGTERM"));
      child.on("exit", (code, signal) => {
        if (signal) process.kill(process.pid, signal);
        else resolveRun(code ?? 0);
      });
    };
    server.on("error", rejectRun);
    server.listen(port, hostName, () => {
      log(
        `[setup] first-run web setup listening on http://${hostName === "0.0.0.0" ? "127.0.0.1" : hostName}:${port}`,
      );
      log(`[setup] homeserver: ${target.homeserver} (server_name=${target.serverName})`);
    });
  });
}
