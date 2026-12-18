// Minimal SMTP client for operator email notifications.
// Supports implicit TLS (usually port 465), plain SMTP (internal relay), and
// STARTTLS upgrade on port 587 when the server advertises it after EHLO.
// Credentials are server env only; agents never receive them.

import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";

export function smtpConfigFromEnv(env = process.env) {
  const host = String(env.AGENT_IM_SMTP_HOST ?? "").trim();
  const to = String(env.AGENT_IM_SMTP_TO ?? "").trim();
  if (!host || !to) return null;
  return {
    host,
    port: Math.max(1, Number(env.AGENT_IM_SMTP_PORT) || 465),
    secure: String(env.AGENT_IM_SMTP_SECURE ?? "1") !== "0",
    user: String(env.AGENT_IM_SMTP_USER ?? ""),
    pass: String(env.AGENT_IM_SMTP_PASS ?? ""),
    from: String(env.AGENT_IM_SMTP_FROM ?? env.AGENT_IM_SMTP_USER ?? "agentim@localhost"),
    to,
    timeoutMs: Math.max(3_000, Number(env.AGENT_IM_SMTP_TIMEOUT_MS) || 10_000),
  };
}

function encodeHeader(value) {
  return `=?UTF-8?B?${Buffer.from(String(value)).toString("base64")}?=`;
}

function messagePayload({ from, to, subject, text }) {
  const body = Buffer.from(String(text ?? ""), "utf8").toString("base64");
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

export class SmtpClient {
  constructor(config) {
    if (!config?.host || !config?.to) throw new Error("SMTP host/to required");
    this.config = config;
  }

  async send({ subject, text, to = null }) {
    const config = this.config;
    let socket = config.secure
      ? tlsConnect({ host: config.host, port: config.port, servername: config.host })
      : netConnect({ host: config.host, port: config.port });
    socket.setTimeout(config.timeoutMs);
    let buffer = "";
    let waiting = null;
    let failure = null;
    let lastResponseText = "";

    const processResponse = () => {
      if (!waiting) return;
      const lines = buffer.split(/\r?\n/);
      const index = lines.findIndex((line) => /^\d{3} /.test(line));
      if (index < 0) return;
      const code = Number(lines[index].slice(0, 3));
      lastResponseText = lines.slice(0, index + 1).join("\n");
      buffer = lines.slice(index + 1).join("\r\n");
      const resolve = waiting;
      waiting = null;
      resolve(code);
    };

    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      processResponse();
    };
    const onTimeout = () => {
      failure = new Error("SMTP timeout");
      socket.destroy();
    };
    const onError = (err) => {
      failure = err;
      if (waiting) {
        const reject = waiting;
        waiting = null;
        reject(err);
      }
    };
    const attach = (target) => {
      target.on("data", onData);
      target.on("timeout", onTimeout);
      target.on("error", onError);
    };
    attach(socket);

    const read = (expected) =>
      new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        waiting = (code) =>
          expected.includes(code) ? resolve(code) : reject(new Error(`SMTP unexpected ${code}`));
        processResponse();
      });

    const write = (line) => socket.write(`${line}\r\n`);

    try {
      await new Promise((resolve, reject) => {
        socket.once(config.secure ? "secureConnect" : "connect", resolve);
        socket.once("error", reject);
      });
      await read([220]);
      write(`EHLO ${config.host}`);
      await read([250]);
      if (!config.secure && /(?:^|\n)250[ -]STARTTLS\b/i.test(lastResponseText)) {
        write("STARTTLS");
        await read([220]);
        socket.removeListener("data", onData);
        socket.removeListener("timeout", onTimeout);
        socket.removeListener("error", onError);
        const plainSocket = socket;
        const secured = await new Promise((resolve, reject) => {
          const tlsSocket = tlsConnect({ socket: plainSocket, servername: config.host });
          tlsSocket.once("secureConnect", () => resolve(tlsSocket));
          tlsSocket.once("error", reject);
        });
        socket = secured;
        socket.setTimeout(config.timeoutMs);
        buffer = "";
        attach(socket);
        write(`EHLO ${config.host}`);
        await read([250]);
      }
      if (config.user) {
        write("AUTH LOGIN");
        await read([334]);
        write(Buffer.from(config.user).toString("base64"));
        await read([334]);
        write(Buffer.from(config.pass).toString("base64"));
        await read([235]);
      }
      write(`MAIL FROM:<${config.from}>`);
      await read([250]);
      write(`RCPT TO:<${to || config.to}>`);
      await read([250, 251]);
      write("DATA");
      await read([354]);
      socket.write(`${messagePayload({ from: config.from, to: config.to, subject, text })}\r\n.\r\n`);
      await read([250]);
      write("QUIT");
      await read([221]).catch(() => {});
      socket.end();
      return { ok: true };
    } catch (err) {
      socket.destroy();
      throw err;
    }
  }
}
