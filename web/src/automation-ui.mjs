export const AUTOMATION_TRIGGER_TYPES = ["schedule", "task", "message", "webhook"];
export const AUTOMATION_ACTION_TYPES = [
  "room.message",
  "task.create",
  "task.dispatch",
  "agent.wake",
  "webhook.post",
];
export const AUTOMATION_TASK_EVENTS = [
  "created",
  "dispatched",
  "done",
  "failed",
  "blocked",
  "awaiting",
  "cancelled",
];
export const AUTOMATION_MESSAGE_TYPES = ["m.text", "m.notice", "m.image", "m.file", "m.audio", "m.video"];
export const AUTOMATION_OPS = ["eq", "neq", "contains", "in", "exists", "gt", "gte", "lt", "lte"];
export const AUTOMATION_RUN_STATUSES = ["queued", "running", "succeeded", "partial", "failed", "skipped"];

export const AUTOMATION_TRIGGER_LABELS = {
  schedule: "定时",
  task: "任务事件",
  message: "房间消息",
  webhook: "入站 Webhook",
};
export const AUTOMATION_ACTION_LABELS = {
  "room.message": "发送房间消息",
  "task.create": "创建任务",
  "task.dispatch": "派发任务",
  "agent.wake": "唤醒 Agent",
  "webhook.post": "调用出站 Webhook",
};
export const AUTOMATION_TASK_EVENT_LABELS = {
  created: "创建",
  dispatched: "派发",
  done: "完成",
  failed: "失败",
  blocked: "阻塞",
  awaiting: "待验收",
  cancelled: "取消",
};
export const AUTOMATION_OP_LABELS = {
  eq: "等于",
  neq: "不等于",
  contains: "包含",
  in: "属于列表",
  exists: "存在",
  gt: "大于",
  gte: "大于等于",
  lt: "小于",
  lte: "小于等于",
};
export const AUTOMATION_RUN_STATUS_LABELS = {
  queued: "排队中",
  running: "运行中",
  succeeded: "成功",
  partial: "部分成功",
  failed: "失败",
  skipped: "已跳过",
};

const CONDITION_PATHS = {
  schedule: ["rule.name", "trigger.schedule.slot", "trigger.schedule.firedAt"],
  task: [
    "rule.name",
    "trigger.task.id",
    "trigger.task.title",
    "trigger.task.status",
    "trigger.task.previousStatus",
    "trigger.task.roomId",
    "trigger.task.goalId",
    "trigger.task.owner",
    "trigger.task.assignee",
    "trigger.task.priority",
    "trigger.task.kind",
    "trigger.task.needsAttention",
    "trigger.task.revision",
    "trigger.task.updatedAt",
  ],
  message: [
    "rule.name",
    "trigger.message.id",
    "trigger.message.roomId",
    "trigger.message.senderId",
    "trigger.message.senderKind",
    "trigger.message.msgtype",
    "trigger.message.text",
    "trigger.message.mentions",
    "trigger.message.createdAt",
  ],
  webhook: ["rule.name", "trigger.webhook.payload.env", "trigger.webhook.payload.status"],
};

const PLACEHOLDER_HINTS = {
  schedule: ["{{rule.name}}", "{{trigger.schedule.slot}}", "{{trigger.schedule.firedAt}}"],
  task: [
    "{{rule.name}}",
    "{{trigger.task.id}}",
    "{{trigger.task.title}}",
    "{{trigger.task.status}}",
    "{{trigger.task.owner}}",
  ],
  message: [
    "{{rule.name}}",
    "{{trigger.message.senderName}}",
    "{{trigger.message.senderId}}",
    "{{trigger.message.text}}",
    "{{trigger.message.roomId}}",
  ],
  webhook: ["{{rule.name}}", "{{trigger.webhook.payload.env}}", "{{trigger.webhook.payload.status}}"],
};

export function conditionPathHints(triggerType) {
  return CONDITION_PATHS[triggerType] ?? ["rule.name"];
}

export function templateHints(triggerType) {
  return PLACEHOLDER_HINTS[triggerType] ?? ["{{rule.name}}"];
}

export function actionFor(type = "room.message", source = null) {
  const base = {
    type,
    roomId: "",
    textTemplate: "",
    mentions: "",
    threadId: "",
    titleTemplate: "",
    descriptionTemplate: "",
    acceptanceTemplate: "",
    ownerId: "",
    goalId: "",
    priority: "0",
    dueAtTemplate: "",
    dispatchNow: false,
    taskId: "",
    agentId: "",
    promptTemplate: "",
    urlTemplate: "",
    bodyTemplate: "{}",
    allowSensitivePayload: false,
  };
  if (!source || typeof source !== "object") return base;
  return {
    ...base,
    type: AUTOMATION_ACTION_TYPES.includes(source.type) ? source.type : type,
    ...Object.fromEntries(
      Object.entries(source.config ?? {}).map(([key, value]) => [
        key,
        Array.isArray(value)
          ? value.join(", ")
          : typeof value === "boolean"
            ? value
            : typeof value === "number"
              ? String(value)
              : String(value ?? ""),
      ]),
    ),
  };
}

export function emptyAutomationForm() {
  return {
    name: "",
    description: "",
    enabled: true,
    triggerType: "schedule",
    scheduleMode: "interval",
    intervalMinutes: "60",
    cron: "0 9 * * *",
    timezone: "",
    taskEvents: ["created"],
    triggerRoomIds: [],
    messageKeywords: "",
    messageMentionIds: "",
    messageSenderKind: "",
    messageMsgtype: "",
    webhookMaxBytes: "65536",
    conditions: [],
    actions: [actionFor("room.message")],
  };
}

export function ruleToForm(rule) {
  const form = emptyAutomationForm();
  if (!rule) return form;
  form.name = String(rule.name ?? "");
  form.description = String(rule.description ?? "");
  form.enabled = rule.enabled !== false;
  const type = rule.trigger?.type ?? "schedule";
  const config = rule.trigger?.config ?? {};
  form.triggerType = AUTOMATION_TRIGGER_TYPES.includes(type) ? type : "schedule";
  if (type === "schedule") {
    form.scheduleMode = config.cron ? "cron" : "interval";
    form.cron = String(config.cron ?? "0 9 * * *");
    form.intervalMinutes = String(config.intervalMinutes ?? 60);
    form.timezone = String(config.timezone ?? "");
  } else if (type === "task") {
    form.taskEvents = Array.isArray(config.events) && config.events.length ? [...config.events] : ["created"];
    form.triggerRoomIds = Array.isArray(config.roomIds) ? [...config.roomIds] : [];
  } else if (type === "message") {
    form.triggerRoomIds = Array.isArray(config.roomIds) ? [...config.roomIds] : [];
    form.messageKeywords = (config.keywords ?? []).join(", ");
    form.messageMentionIds = (config.mentionIds ?? []).join(", ");
    form.messageSenderKind = config.senderKinds?.[0] ?? "";
    form.messageMsgtype = config.msgtypes?.[0] ?? "";
  } else if (type === "webhook") {
    form.webhookMaxBytes = String(config.maxBytes ?? 65536);
  }
  form.conditions = (rule.conditions?.all ?? []).map((condition) => ({
    path: String(condition.path ?? "rule.name"),
    op: AUTOMATION_OPS.includes(condition.op) ? condition.op : "eq",
    value:
      condition.op === "exists"
        ? condition.value
          ? "true"
          : "false"
        : Array.isArray(condition.value)
          ? condition.value.join(", ")
          : String(condition.value ?? ""),
  }));
  form.actions =
    Array.isArray(rule.actions) && rule.actions.length
      ? rule.actions.map((action) => actionFor(action.type, action))
      : [actionFor("room.message")];
  return form;
}

export function splitAutomationList(value) {
  return [
    ...new Set(
      String(value ?? "")
        .split(/[,\n，]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function parseCronField(field, min, max, { weekday = false } = {}) {
  const values = new Set();
  const wildcard = field === "*";
  for (const part of String(field).split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step <= 0) throw new Error("cron 步长无效");
    let start;
    let end;
    if (range === "*") {
      start = min;
      end = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-").map(Number);
      start = a;
      end = b;
    } else {
      start = Number(range);
      end = start;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < min || end > max) {
      throw new Error("cron 数值范围无效");
    }
    for (let value = start; value <= end; value += step) {
      values.add(weekday && value === 7 ? 0 : value);
    }
  }
  if (!values.size) throw new Error("cron 字段无效");
  return { values, wildcard };
}

const TZ_FORMATTERS = new Map();

function zoneFormatter(timeZone) {
  let formatter = TZ_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    TZ_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

function zonedParts(ms, formatter) {
  const out = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = part.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
  };
}

function zonedWallToUtc(year, month, day, hour, minute, formatter) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall;
  for (let i = 0; i < 3; i += 1) {
    const parts = zonedParts(guess, formatter);
    const observed = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    const next = wall - (observed - guess);
    if (next === guess) break;
    guess = next;
  }
  const check = zonedParts(guess, formatter);
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute
  ) {
    return null;
  }
  return guess;
}

function nextCronInZone(expression, from, timeZone) {
  const fields = String(expression ?? "")
    .trim()
    .split(/\s+/);
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 7, { weekday: true });
  const formatter = zoneFormatter(timeZone);
  const start = zonedParts(from, formatter);
  const hours = [...hour.values].sort((a, b) => a - b);
  const minutes = [...minute.values].sort((a, b) => a - b);
  for (let offset = 0; offset <= 366; offset += 1) {
    const calendar = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const year = calendar.getUTCFullYear();
    const monthValue = calendar.getUTCMonth() + 1;
    const day = calendar.getUTCDate();
    if (!month.values.has(monthValue)) continue;
    const domOk = dom.values.has(day);
    const dowOk = dow.values.has(calendar.getUTCDay());
    const dayOk =
      dom.wildcard && dow.wildcard ? true : dom.wildcard ? dowOk : dow.wildcard ? domOk : domOk || dowOk;
    if (!dayOk) continue;
    for (const hourValue of hours) {
      for (const minuteValue of minutes) {
        const utc = zonedWallToUtc(year, monthValue, day, hourValue, minuteValue, formatter);
        if (utc !== null && utc > from) return new Date(utc).toISOString();
      }
    }
  }
  return null;
}

export function validateCronExpression(expression, timeZone = "", now = Date.now()) {
  const value = String(expression ?? "").trim();
  if (!value) return { ok: false, error: "请输入 cron 表达式" };
  const zone = String(timeZone ?? "").trim();
  if (zone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
    } catch {
      return { ok: false, error: "时区无效，请使用 IANA 时区（如 Asia/Shanghai 或 UTC）" };
    }
  }
  const fields = value.split(/\s+/);
  if (fields.length !== 5) return { ok: false, error: "cron 需要 5 个字段（分 时 日 月 周）" };
  try {
    if (zone) {
      if (!nextCronInZone(value, now, zone)) return { ok: false, error: "cron 表达式永远不会命中" };
      return { ok: true };
    }
    const minute = parseCronField(fields[0], 0, 59);
    const hour = parseCronField(fields[1], 0, 23);
    const dom = parseCronField(fields[2], 1, 31);
    const month = parseCronField(fields[3], 1, 12);
    const dow = parseCronField(fields[4], 0, 7, { weekday: true });
    const start = new Date(now);
    start.setSeconds(0, 0);
    start.setMinutes(start.getMinutes() + 1);
    for (let offset = 0; offset < 366 * 1440; offset += 1) {
      const date = new Date(start.getTime() + offset * 60_000);
      const domOk = dom.values.has(date.getDate());
      const dowOk = dow.values.has(date.getDay());
      const dayOk =
        dom.wildcard && dow.wildcard ? true : dom.wildcard ? dowOk : dow.wildcard ? domOk : domOk || dowOk;
      if (
        dayOk &&
        month.values.has(date.getMonth() + 1) &&
        hour.values.has(date.getHours()) &&
        minute.values.has(date.getMinutes())
      ) {
        return { ok: true };
      }
    }
    return { ok: false, error: "cron 表达式永远不会命中" };
  } catch (error) {
    return { ok: false, error: error.message || "cron 表达式无效" };
  }
}

function conditionPathAllowed(triggerType, path) {
  const segments = String(path).split(".");
  if (
    segments.length < 2 ||
    segments.length > 6 ||
    !["trigger", "rule"].includes(segments[0]) ||
    segments.some((part) => !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(part)) ||
    segments.some((part) => ["__proto__", "prototype", "constructor"].includes(part))
  ) {
    return false;
  }
  if (triggerType === "webhook" && path.startsWith("trigger.webhook.payload.")) return true;
  return conditionPathHints(triggerType).includes(path);
}

function parseConditionValue(condition, triggerType, index) {
  const path = String(condition.path ?? "").trim();
  if (!path) throw new Error(`第 ${index + 1} 个条件缺少字段路径`);
  if (!conditionPathAllowed(triggerType, path)) {
    throw new Error(`第 ${index + 1} 个条件路径不在当前触发器白名单中：${path}`);
  }
  const op = String(condition.op ?? "eq");
  if (!AUTOMATION_OPS.includes(op)) throw new Error(`第 ${index + 1} 个条件操作符无效`);
  let value = condition.value;
  if (op === "exists") {
    value = String(value) !== "false";
  } else if (["gt", "gte", "lt", "lte"].includes(op)) {
    value = Number(value);
    if (value === "" || !Number.isFinite(value)) throw new Error(`第 ${index + 1} 个条件需要数字`);
  } else if (op === "in") {
    value = splitAutomationList(value);
    if (!value.length) throw new Error(`第 ${index + 1} 个条件需要至少一个列表值`);
    if (value.length > 20) throw new Error(`第 ${index + 1} 个条件列表最多 20 项`);
  } else {
    value = String(value ?? "").trim();
    if (op === "contains" && value.length > 500) throw new Error(`第 ${index + 1} 个条件文本过长`);
  }
  return { path, op, value };
}

function buildTriggerPayload(form) {
  const type = form.triggerType;
  if (type === "schedule") {
    if (form.scheduleMode === "cron") {
      const checked = validateCronExpression(form.cron, form.timezone);
      if (!checked.ok) throw new Error(checked.error);
      return {
        type,
        config: { cron: String(form.cron).trim(), timezone: String(form.timezone ?? "").trim() || null },
      };
    }
    const interval = Number(form.intervalMinutes);
    if (!Number.isInteger(interval) || interval < 1 || interval > 525_600) {
      throw new Error("间隔必须是 1–525600 分钟的整数");
    }
    return { type, config: { intervalMinutes: interval } };
  }
  if (type === "task") {
    const events = [...new Set(form.taskEvents ?? [])];
    if (!events.length || events.some((event) => !AUTOMATION_TASK_EVENTS.includes(event))) {
      throw new Error("请至少选择一个有效的任务事件");
    }
    return {
      type,
      config: {
        events,
        roomIds: [...new Set(form.triggerRoomIds ?? [])],
      },
    };
  }
  if (type === "message") {
    const keywords = splitAutomationList(form.messageKeywords);
    if (keywords.length > 20 || keywords.some((item) => item.length > 100)) {
      throw new Error("消息关键字最多 20 个，每个最多 100 字符");
    }
    return {
      type,
      config: {
        roomIds: [...new Set(form.triggerRoomIds ?? [])],
        keywords,
        mentionIds: splitAutomationList(form.messageMentionIds),
        senderKinds: form.messageSenderKind ? [form.messageSenderKind] : [],
        msgtypes: form.messageMsgtype ? [form.messageMsgtype] : [],
      },
    };
  }
  if (type === "webhook") {
    const maxBytes = Number(form.webhookMaxBytes);
    if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 65_536) {
      throw new Error("Webhook 最大请求体必须是 1024–65536 字节");
    }
    return { type, config: { maxBytes } };
  }
  throw new Error("触发器类型无效");
}

function buildActionPayload(action, index) {
  const type = action.type;
  if (!AUTOMATION_ACTION_TYPES.includes(type)) throw new Error(`第 ${index + 1} 个动作类型无效`);
  if (type === "room.message") {
    const roomId = String(action.roomId ?? "").trim();
    const textTemplate = String(action.textTemplate ?? "");
    if (!roomId) throw new Error(`第 ${index + 1} 个动作需要目标房间`);
    if (!textTemplate.trim()) throw new Error(`第 ${index + 1} 个动作需要消息模板`);
    return {
      type,
      config: {
        roomId,
        textTemplate,
        mentions: splitAutomationList(action.mentions),
        threadId: String(action.threadId ?? "").trim() || null,
      },
    };
  }
  if (type === "task.create") {
    const titleTemplate = String(action.titleTemplate ?? "");
    if (!titleTemplate.trim()) throw new Error(`第 ${index + 1} 个动作需要任务标题模板`);
    const priority = Number(action.priority || 0);
    if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
      throw new Error(`第 ${index + 1} 个动作优先级必须是 -1000–1000 的整数`);
    }
    return {
      type,
      config: {
        titleTemplate,
        descriptionTemplate: String(action.descriptionTemplate ?? ""),
        acceptanceTemplate: String(action.acceptanceTemplate ?? ""),
        roomId: String(action.roomId ?? "").trim() || null,
        ownerId: String(action.ownerId ?? "").trim() || null,
        goalId: String(action.goalId ?? "").trim() || null,
        priority,
        dueAtTemplate: String(action.dueAtTemplate ?? ""),
        dispatchNow: Boolean(action.dispatchNow),
      },
    };
  }
  if (type === "task.dispatch") {
    return {
      type,
      config: {
        taskId: String(action.taskId ?? "").trim() || null,
        agentId: String(action.agentId ?? "").trim() || null,
      },
    };
  }
  if (type === "agent.wake") {
    const agentId = String(action.agentId ?? "").trim();
    const roomId = String(action.roomId ?? "").trim();
    if (!agentId || !roomId) throw new Error(`第 ${index + 1} 个动作需要 Agent 和房间`);
    return {
      type,
      config: {
        agentId,
        roomId,
        promptTemplate: String(action.promptTemplate ?? ""),
      },
    };
  }
  const urlTemplate = String(action.urlTemplate ?? "").trim();
  if (!urlTemplate) throw new Error(`第 ${index + 1} 个动作需要 Webhook URL 模板`);
  if (!/^https?:\/\//i.test(urlTemplate)) {
    throw new Error(`第 ${index + 1} 个动作的 Webhook URL 必须以 http(s):// 开头`);
  }
  const bodyTemplate = String(action.bodyTemplate ?? "{}");
  if (bodyTemplate.length > 65_536) throw new Error(`第 ${index + 1} 个动作的 Webhook JSON 过长`);
  if (!bodyTemplate.includes("{{")) {
    let parsed;
    try {
      parsed = JSON.parse(bodyTemplate);
    } catch {
      throw new Error(`第 ${index + 1} 个动作的 Webhook JSON 格式无效`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`第 ${index + 1} 个动作的 Webhook JSON 必须是 object`);
    }
  }
  return {
    type,
    config: {
      urlTemplate,
      bodyTemplate,
      allowSensitivePayload: Boolean(action.allowSensitivePayload),
    },
  };
}

export function buildAutomationPayload(form) {
  const name = String(form.name ?? "").trim();
  if (!name) throw new Error("请输入规则名称");
  if (name.length > 120) throw new Error("规则名称最多 120 字符");
  const description = String(form.description ?? "").trim();
  if (description.length > 2000) throw new Error("规则说明最多 2000 字符");
  const trigger = buildTriggerPayload(form);
  const conditions = (form.conditions ?? []).map((condition, index) =>
    parseConditionValue(condition, trigger.type, index),
  );
  if (conditions.length > 10) throw new Error("条件最多 10 条");
  const actions = (form.actions ?? []).map(buildActionPayload);
  if (!actions.length) throw new Error("至少需要一个动作");
  if (actions.length > 10) throw new Error("动作最多 10 个");
  return {
    name,
    description,
    enabled: Boolean(form.enabled),
    trigger,
    conditions: { all: conditions },
    actions,
  };
}

export function triggerSummary(rule) {
  const trigger = rule?.trigger;
  const config = trigger?.config ?? {};
  if (trigger?.type === "schedule") {
    return config.cron
      ? `定时 ${config.cron}${config.timezone ? ` · ${config.timezone}` : ""}`
      : `每 ${config.intervalMinutes ?? "?"} 分钟`;
  }
  if (trigger?.type === "task") {
    const events = (config.events ?? []).map((event) => AUTOMATION_TASK_EVENT_LABELS[event] ?? event);
    return `任务${events.length ? ` · ${events.join("/")}` : ""}${config.roomIds?.length ? ` · ${config.roomIds.length} 房间` : ""}`;
  }
  if (trigger?.type === "message") {
    const parts = [];
    if (config.roomIds?.length) parts.push(`${config.roomIds.length} 房间`);
    if (config.keywords?.length) parts.push(`关键字 ${config.keywords.length}`);
    return `房间消息${parts.length ? ` · ${parts.join(" · ")}` : ""}`;
  }
  if (trigger?.type === "webhook")
    return `入站 Webhook · ≤${Math.round((config.maxBytes ?? 65_536) / 1024)} KiB`;
  return trigger?.type ?? "未知触发器";
}

export function actionSummary(action) {
  const type = action?.type ?? "";
  const label = AUTOMATION_ACTION_LABELS[type] ?? type;
  const config = action?.config ?? {};
  if (type === "room.message") return config.roomId ? `${label} · ${config.roomId}` : label;
  if (type === "task.create")
    return config.titleTemplate ? `${label} · ${config.titleTemplate.slice(0, 40)}` : label;
  if (type === "task.dispatch") return config.agentId ? `${label} · ${config.agentId}` : label;
  if (type === "agent.wake") return config.agentId ? `${label} · ${config.agentId}` : label;
  if (type === "webhook.post") {
    try {
      return `${label} · ${new URL(config.urlTemplate).host}`;
    } catch {
      return label;
    }
  }
  return label;
}

export function formatDate(value) {
  const ms = Date.parse(value ?? "");
  if (!Number.isFinite(ms)) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}
