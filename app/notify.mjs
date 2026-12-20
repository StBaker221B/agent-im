// Operator notifications: room message + webhook. Email is optional and is
// sent by the server through an injected sender (SMTP credentials stay in
// server config, never in agent prompts).
import { validateOutboundWebhookUrl } from "./outbound-url.mjs";

export class OperatorNotifier {
  constructor({ getPolicy, sendRoom = null, sendEmail = null, fetchImpl = fetch, now = Date.now }) {
    this.getPolicy = getPolicy;
    this.sendRoom = sendRoom;
    this.sendEmail = sendEmail;
    this.fetch = fetchImpl;
    this.now = now;
  }

  config() {
    return this.getPolicy()?.operator ?? {};
  }

  async notify({ title, text, severity = "medium", issueId = null, actor = null, event = null }) {
    const cfg = this.config();
    const at = new Date(this.now()).toISOString();
    const attempts = [];
    if (cfg.roomId && this.sendRoom) {
      try {
        await this.sendRoom(cfg.roomId, `[${severity}] ${title}\n${text}`, { actor, event });
        attempts.push("room");
      } catch {
        attempts.push("room:error");
      }
    }
    if (cfg.webhookUrl) {
      // Re-check at send time: stored policy may predate validation or have
      // been edited directly on disk.
      const target = validateOutboundWebhookUrl(cfg.webhookUrl);
      if (!target.ok) {
        attempts.push("webhook:blocked");
      } else {
        try {
          const payload =
            cfg.webhookType === "feishu"
              ? {
                  msg_type: "text",
                  content: {
                    text: `[Agent IM ${severity}] ${title}
${text}`,
                  },
                }
              : { source: "agent-im", title, text, severity, issueId, at };
          const res = await this.fetch(target.url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(5_000),
          });
          attempts.push(res.ok ? "webhook" : `webhook:${res.status}`);
        } catch {
          attempts.push("webhook:error");
        }
      }
    }
    if (cfg.email && this.sendEmail) {
      try {
        await this.sendEmail({ to: cfg.email, subject: `[Agent IM ${severity}] ${title}`, text });
        attempts.push("email");
      } catch {
        attempts.push("email:error");
      }
    }
    return attempts;
  }
}
