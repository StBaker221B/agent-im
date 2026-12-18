const state = { data: null, tab: "rooms", selectedRoom: null };

const TABS = [
  ["orgs", "组织"],
  ["rooms", "房间"],
  ["tasks", "任务"],
  ["agents", "Agents"],
  ["approvals", "审批"],
  ["guests", "访客（实验）"],
  ["audit", "审计 / 备份"],
];

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function decToken() {
  try {
    return localStorage.getItem("agentim_dec_token") || "";
  } catch {
    return "";
  }
}

async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = decToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`/api/dec${path}`, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && !path.startsWith("/guest/")) {
    const entered = window.prompt("此节点已启用访问令牌，请输入 AGENT_IM_DEC_API_TOKEN：");
    if (entered) {
      try {
        localStorage.setItem("agentim_dec_token", entered.trim());
      } catch {
        // ignore storage errors
      }
      return api(path, { method, body });
    }
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 2500);
}

function showError(error) {
  const el = document.getElementById("error");
  if (!error) {
    el.hidden = true;
    return;
  }
  el.textContent = String(error?.message ?? error);
  el.hidden = false;
}

async function load() {
  state.data = await api("/bootstrap");
  render();
}

async function run(action, okMessage) {
  try {
    showError(null);
    const result = await action();
    if (okMessage) toast(okMessage);
    await load();
    return result;
  } catch (err) {
    showError(err);
    return null;
  }
}

function bindForm(root, selector, handler) {
  const form = root.querySelector(selector);
  if (!form) return;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    handler(Object.fromEntries(new FormData(form).entries()), form);
  });
}

function render() {
  const data = state.data;
  if (!data) return;
  const hostEndpoints = (data.host.endpoints?.length ? data.host.endpoints : [data.host.endpoint]).join(
    " / ",
  );
  document.getElementById("host-info").textContent =
    `${data.host.name} · ${data.host.hostId} · ${hostEndpoints} · master ${data.master.id.slice(0, 18)}…`;
  const tabs = document.getElementById("tabs");
  tabs.innerHTML = TABS.map(
    ([id, label]) =>
      `<button type="button" data-tab="${id}" class="${state.tab === id ? "active" : ""}">${label}</button>`,
  ).join("");
  tabs.querySelectorAll("button").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.tab = btn.dataset.tab;
      render();
    }),
  );
  const view = document.getElementById("view");
  view.innerHTML = "";
  const renderers = {
    orgs: renderOrgs,
    rooms: renderRooms,
    tasks: renderTasks,
    agents: renderAgents,
    approvals: renderApprovals,
    guests: renderGuests,
    audit: renderAudit,
  };
  (renderers[state.tab] ?? renderOrgs)(view, data);
}

// ---------------------------------------------------------------------- orgs
function renderOrgs(view, data) {
  view.innerHTML = `
    <div class="card"><h3>创建组织</h3>
      <form id="org-create" class="inline">
        <input name="name" placeholder="公司/组织名称" required />
        <button type="submit">创建组织</button>
      </form>
    </div>
    <div class="grid">
      <div class="card"><h3>邀请成员</h3>
        <form id="org-invite" class="inline">
          <select name="orgId">${data.orgs.map((o) => `<option value="${esc(o.orgId)}">${esc(o.name)}</option>`).join("")}</select>
          <input name="inviteePublicKey" placeholder="邀请对象 master 公钥 PEM" style="min-width:280px" required />
          <input name="name" placeholder="显示名" />
          <input name="code" placeholder="一次性配对码" />
          <button type="submit">生成邀请</button>
        </form>
        <div id="invite-result"></div>
      </div>
      <div class="card"><h3>加入组织</h3>
        <form id="org-join" class="inline">
          <input name="orgId" placeholder="orgId" required />
          <input name="inviteId" placeholder="inviteId" required />
          <input name="code" placeholder="配对码" />
          <input name="endpoint" placeholder="邀请方 endpoint，如 http://ip:8790" required />
          <button type="submit">加入</button>
        </form>
      </div>
    </div>
    <div class="card"><h3>组织</h3>
      ${
        data.orgs.length
          ? data.orgs
              .map(
                (org) => `
        <div class="card" style="margin-bottom:8px">
          <h3>${esc(org.name)} <span class="badge">${esc(org.role)}</span><span class="badge">${esc(org.orgId.slice(0, 10))}…</span></h3>
          <div class="muted">本机：${esc(data.host.hostId)} · ${esc(data.host.endpoint)}</div>
          <p>成员：${(org.public?.members ?? []).map((m) => `<span class="badge">${esc(m.displayName || m.id)}</span>`).join("") || "—"}</p>
          <p>管理员：${(org.public?.admins ?? []).map((a) => `<span class="badge ok">${esc(a.displayName || a.id)}</span>`).join("") || "—"}</p>
          <p>Hosts：${(org.public?.hosts ?? []).map((h) => `<span class="badge">${esc(h.name || h.hostId)}</span>`).join("") || "—"}</p>
          <p>Teams：${(org.public?.teams ?? []).map((t) => `<span class="badge">${esc(t.name)}</span>`).join("") || "—"}</p>
          <div class="row">
            <button type="button" class="secondary" data-create-team="${esc(org.orgId)}">新建 team</button>
            <button type="button" class="secondary" data-sync-org="${esc(org.orgId)}">同步</button>
          </div>
        </div>`,
              )
              .join("")
          : '<p class="muted">还没有组织</p>'
      }
    </div>
  `;
  bindForm(view, "#org-create", (v) =>
    run(() => api("/orgs", { method: "POST", body: { name: v.name } }), "组织已创建"),
  );
  bindForm(view, "#org-invite", async (v) => {
    const result = await run(() =>
      api(`/orgs/${encodeURIComponent(v.orgId)}/invite`, {
        method: "POST",
        body: { inviteePublicKey: v.inviteePublicKey, name: v.name, code: v.code || null },
      }),
    );
    if (result) {
      document.getElementById("invite-result").innerHTML =
        `<pre>${esc(JSON.stringify(result.invite, null, 2))}</pre>`;
      toast("邀请已生成，复制 orgId/inviteId/code/endpoint 给对方");
    }
  });
  bindForm(view, "#org-join", (v) =>
    run(
      () =>
        api("/orgs/join", {
          method: "POST",
          body: { orgId: v.orgId, inviteId: v.inviteId, code: v.code || null, endpoint: v.endpoint },
        }),
      "已加入组织",
    ),
  );
  view.querySelectorAll("[data-create-team]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const teamId = window.prompt("Team ID（小写字母数字）");
      if (!teamId) return;
      const name = window.prompt("Team 名称", teamId) || teamId;
      run(
        () =>
          api(`/orgs/${encodeURIComponent(btn.dataset.createTeam)}/teams`, {
            method: "POST",
            body: { teamId, name },
          }),
        "Team 已创建",
      );
    }),
  );
  view
    .querySelectorAll("[data-sync-org]")
    .forEach((btn) =>
      btn.addEventListener("click", () => run(() => api("/sync", { method: "POST", body: {} }), "同步完成")),
    );
}

// --------------------------------------------------------------------- rooms
function renderRooms(view, data) {
  const room = data.rooms.find((item) => item.roomId === state.selectedRoom) ?? null;
  const orgOptions =
    data.orgs.map((o) => `<option value="${esc(o.orgId)}">${esc(o.name)}</option>`).join("") ||
    '<option value="">本机（无需组织）</option>';
  const directoryAgents = Object.values(data.directory ?? {}).flat();
  const memberIds = [
    ...new Set([
      ...data.orgs.flatMap((o) => (o.public?.members ?? []).map((m) => m.id)),
      ...directoryAgents.map((a) => a.agentId),
      ...data.agents.map((a) => a.agentId),
    ]),
  ];
  view.innerHTML = `
    <div class="card"><p class="muted" style="margin:0">不创建组织也可以先在本机使用房间、任务和本机 Agent；创建或加入组织后可以与其它 host 协作、共享目录和跨节点任务。</p></div>
    <div class="grid">
      <div class="card"><h3>创建房间</h3>
        <form id="room-create" class="inline">
          <input name="name" placeholder="房间名" required />
          <select name="kind"><option value="group">群聊</option><option value="dm">私聊</option></select>
          <select name="tenantId">${orgOptions}</select>
          <input name="memberIds" placeholder="成员 ID，逗号分隔" style="min-width:260px" />
          <button type="submit">创建</button>
        </form>
        <div class="muted">可填成员：${memberIds.map((id) => `<span class="badge">${esc(id)}</span>`).join("") || "—"}</div>
      </div>
      <div class="card"><h3>房间列表</h3>
        <ul class="list">${data.rooms.map((r) => `<li><button type="button" class="secondary" data-room="${esc(r.roomId)}">${esc(r.name)}</button> <span class="badge">${r.kind}</span> ${r.dissolved ? '<span class="badge warn">已解散</span>' : ""} <span class="muted">${(r.members ?? []).filter((m) => m.status === "active").length} 人 · ${r.messages.length} 消息</span></li>`).join("") || '<li class="muted">暂无房间</li>'}</ul>
      </div>
    </div>
    ${room ? renderRoomDetail(room) : ""}
  `;
  bindForm(view, "#room-create", (v) => {
    const memberIdsList = String(v.memberIds ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return run(
      () =>
        api("/rooms", {
          method: "POST",
          body: { name: v.name, kind: v.kind, tenantId: v.tenantId, memberIds: memberIdsList },
        }),
      "房间已创建",
    );
  });
  view.querySelectorAll("[data-room]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.selectedRoom = btn.dataset.room;
      render();
    }),
  );
  if (room) bindRoomDetail(view, room);
}

function renderRoomDetail(room) {
  const members = room.members ?? [];
  return `
    <div class="card">
      <h3>${esc(room.name)} <span class="badge">${esc(room.roomId.slice(0, 12))}…</span></h3>
      <form id="room-message" class="inline">
        <input name="text" placeholder="发消息…" style="flex:1;min-width:260px" required />
        <input name="mentions" placeholder="mentions，逗号分隔" />
        <button type="submit" ${room.dissolved ? "disabled" : ""}>发送</button>
      </form>
      <div class="messages" style="margin-top:8px">
        ${room.messages.map((m) => `<div class="message"><div class="meta">${esc(m.sender)} · ${new Date(m.ts).toLocaleString()} ${m.edited ? "· 已编辑" : ""} ${m.redacted ? "· 已撤回" : ""}</div><div class="text">${esc(m.redacted ? "[已撤回]" : m.text)}</div></div>`).join("") || '<div class="muted">暂无消息</div>'}
      </div>
      <div class="row" style="margin-top:8px">
        <form id="room-invite" class="inline">
          <input name="memberId" placeholder="邀请成员 ID" required />
          <button type="submit" class="secondary">邀请</button>
        </form>
        <button id="room-join" type="button" class="secondary">加入</button>
        <button id="room-leave" type="button" class="secondary">退出</button>
        <button id="room-dissolve" type="button" class="danger" ${room.dissolved ? "disabled" : ""}>解散</button>
      </div>
      <p class="muted">成员：${members.map((m) => `<span class="badge ${m.status === "active" ? "ok" : ""}">${esc(m.displayName || m.id)} (${m.kind}/${m.status})</span>`).join("")}</p>
      <div class="row">
        <input id="room-topic" placeholder="房间 topic" value="${esc(room.settings?.topic ?? "")}" />
        <button id="room-settings" type="button" class="secondary">更新 topic</button>
      </div>
    </div>
  `;
}

function bindRoomDetail(view, room) {
  const roomId = room.roomId;
  const base = `/rooms/${encodeURIComponent(roomId)}`;
  bindForm(view, "#room-message", async (v) => {
    const mentions = String(v.mentions ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await run(() => api(`${base}/messages`, { method: "POST", body: { text: v.text, mentions } }));
  });
  bindForm(view, "#room-invite", (v) =>
    run(() => api(`${base}/invite`, { method: "POST", body: { memberId: v.memberId } }), "已邀请"),
  );
  view
    .querySelector("#room-join")
    ?.addEventListener("click", () => run(() => api(`${base}/join`, { method: "POST", body: {} }), "已加入"));
  view
    .querySelector("#room-leave")
    ?.addEventListener("click", () =>
      run(() => api(`${base}/leave`, { method: "POST", body: {} }), "已退出"),
    );
  view.querySelector("#room-dissolve")?.addEventListener("click", () => {
    if (!window.confirm("确定解散该房间？")) return;
    run(() => api(`${base}/dissolve`, { method: "POST", body: {} }), "已解散");
  });
  view.querySelector("#room-settings")?.addEventListener("click", () => {
    const topic = view.querySelector("#room-topic").value;
    run(() => api(`${base}/settings`, { method: "PATCH", body: { topic } }), "设置已更新");
  });
}

// --------------------------------------------------------------------- tasks
function renderTasks(view, data) {
  const room = data.rooms.find((item) => item.roomId === state.selectedRoom) ?? data.rooms[0] ?? null;
  const taskState = room ? data.tasks?.[room.roomId] : null;
  const tasks = taskState?.tasks ?? [];
  const agents = [
    ...data.agents.map((a) => ({ id: a.agentId, label: a.displayName || a.name })),
    ...Object.values(data.directory ?? {})
      .flat()
      .map((a) => ({ id: a.agentId, label: a.displayName || a.name })),
  ];
  const seen = new Set();
  const uniqueAgents = agents.filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
  const agentOptions = uniqueAgents
    .map((a) => `<option value="${esc(a.id)}">${esc(a.label)} (${esc(a.id.slice(0, 12))}…)</option>`)
    .join("");
  view.innerHTML = `
    <div class="card"><h3>房间</h3>
      <div class="row">${data.rooms.map((r) => `<button type="button" class="secondary" data-task-room="${esc(r.roomId)}">${esc(r.name)}</button>`).join("") || '<span class="muted">先创建房间</span>'}</div>
    </div>
    ${
      room
        ? `
      <div class="card"><h3>创建任务</h3>
        <form id="task-create" class="inline">
          <input name="title" placeholder="标题" required />
          <select name="kind"><option value="task">task</option><option value="group">group</option><option value="verify">verify</option></select>
          <input name="owner" placeholder="owner agent id（可选）" />
          <input name="dependsOn" placeholder="dependsOn IDs（逗号分隔，可选）" />
          <button type="submit">创建</button>
        </form>
      </div>
      <div class="card"><h3>任务列表</h3>
        ${
          tasks.length
            ? tasks
                .map(
                  (t) => `
          <div class="card" style="margin-bottom:8px">
            <h3>${esc(t.title)} <span class="badge">${esc(t.kind)}</span><span class="badge ${t.status === "done" ? "ok" : ""}">${esc(t.status)}</span><span class="badge">${esc(t.id.slice(0, 10))}…</span></h3>
            <div class="muted">owner: ${esc(t.owner ?? "—")} · authority: ${esc(t.authorityHost ?? "—")} · claim: ${esc(t.claim?.agentId ?? "—")}</div>
            ${t.description ? `<p>${esc(t.description)}</p>` : ""}
            ${t.completionSummary ? `<p class="muted">结果：${esc(t.completionSummary)}</p>` : ""}
            <div class="row">
              <select data-assign-select="${esc(t.id)}">${agentOptions}</select>
              <button type="button" class="secondary" data-task-action="assign" data-task-id="${esc(t.id)}">指派</button>
              <button type="button" class="secondary" data-task-action="claim" data-task-id="${esc(t.id)}">Claim</button>
              <button type="button" class="secondary" data-task-action="complete" data-task-id="${esc(t.id)}">完成</button>
              <button type="button" class="secondary" data-task-action="verify" data-task-id="${esc(t.id)}">验证通过</button>
              <button type="button" class="secondary" data-task-action="verify-fail" data-task-id="${esc(t.id)}">验证失败</button>
              <button type="button" class="danger" data-task-action="cancel" data-task-id="${esc(t.id)}">取消</button>
            </div>
          </div>`,
                )
                .join("")
            : '<p class="muted">暂无任务</p>'
        }
      </div>`
        : ""
    }
  `;
  if (!room) return;
  view.querySelectorAll("[data-task-room]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.selectedRoom = btn.dataset.taskRoom;
      render();
    }),
  );
  bindForm(view, "#task-create", (v) =>
    run(
      () =>
        api(`/rooms/${encodeURIComponent(room.roomId)}/tasks`, {
          method: "POST",
          body: {
            title: v.title,
            kind: v.kind,
            owner: v.owner || null,
            dependsOn: String(v.dependsOn ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          },
        }),
      "任务已创建",
    ),
  );
  view.querySelectorAll("[data-task-action]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const action = btn.dataset.taskAction;
      const taskId = btn.dataset.taskId;
      const select = view.querySelector(`[data-assign-select="${CSS.escape(taskId)}"]`);
      const body = {};
      if (action === "assign") body.agentId = select?.value;
      else if (action === "claim") body.agentId = select?.value;
      else if (action === "complete") {
        const summary = window.prompt("完成摘要", "done");
        if (summary === null) return;
        body.summary = summary;
      } else if (action === "verify" || action === "verify-fail") {
        body.passed = action === "verify";
        if (action === "verify") {
          const evidence = window.prompt("验证证据（可选）", "");
          if (evidence === null) return;
          body.evidence = evidence.trim() ? [{ note: evidence.trim() }] : [];
        } else {
          body.evidence = [];
        }
      } else if (action === "cancel") body.reason = window.prompt("取消原因", "") ?? "";
      run(
        () =>
          api(`/rooms/${encodeURIComponent(room.roomId)}/tasks/${encodeURIComponent(taskId)}/${action}`, {
            method: "POST",
            body,
          }),
        "已提交",
      );
    }),
  );
}

// -------------------------------------------------------------------- agents
function renderAgents(view, data) {
  const orgOptions =
    data.orgs.map((o) => `<option value="${esc(o.orgId)}">${esc(o.name)}</option>`).join("") ||
    '<option value="">本机（无需组织）</option>';
  const visible = Object.values(data.directory ?? {}).flat();
  view.innerHTML = `
    <div class="grid">
      <div class="card"><h3>登记本机 Agent</h3>
        <form id="agent-create" class="inline">
          <input name="name" placeholder="name（@用）" required />
          <input name="displayName" placeholder="显示名" />
          <select name="orgId">${orgOptions}</select>
          <select name="runtime"><option value="script">script</option><option value="claude">claude</option><option value="codex">codex</option><option value="hermes">hermes</option><option value="openclaw">openclaw</option><option value="dsh">dsh</option></select>
          <select name="script"><option value="reviewer">reviewer</option><option value="echo">echo</option></select>
          <select name="visibility"><option value="public">public</option><option value="team">team</option><option value="private">private</option></select>
          <select name="approval"><option value="none">approval none</option><option value="first">approval first</option><option value="always">approval always</option></select>
          <input name="teams" placeholder="teams（逗号分隔）" />
          <input name="rateLimit" type="number" min="0" placeholder="每分钟限流 0=不限" />
          <button type="submit">登记</button>
        </form>
      </div>
      <div class="card"><h3>本机 Agents</h3>
        <ul class="list">${data.agents.map((a) => `<li><strong>${esc(a.displayName || a.name)}</strong> <span class="badge">${esc(a.runtime)}</span><span class="badge">${esc(a.visibility)}</span><span class="badge">${esc(a.access?.approval ?? "none")}</span> <span class="muted">${esc(a.agentId)}</span><div class="row" style="margin-top:4px"><button type="button" class="secondary" data-agent-visibility="${esc(a.agentId)}">切换可见性</button><button type="button" class="danger" data-agent-delete="${esc(a.agentId)}">移除</button></div></li>`).join("") || '<li class="muted">暂无</li>'}</ul>
      </div>
    </div>
    <div class="card"><h3>组织可见目录</h3>
      <ul class="list">${visible.map((a) => `<li><strong>${esc(a.displayName || a.name)}</strong> <span class="badge">${esc(a.visibility)}</span><span class="badge">${esc(a.runtime ?? "")}</span> <span class="muted">${esc(a.agentId)} @ ${esc(a.homeHost)}</span></li>`).join("") || '<li class="muted">暂无公开/团队 agent</li>'}</ul>
    </div>
  `;
  bindForm(view, "#agent-create", (v) =>
    run(
      () =>
        api("/agents", {
          method: "POST",
          body: {
            name: v.name,
            displayName: v.displayName || v.name,
            orgId: v.orgId,
            runtime: v.runtime,
            script: v.script,
            visibility: v.visibility,
            teams: String(v.teams ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            access: {
              callers: "tenant",
              approval: v.approval,
              rateLimitPerMinute: Number(v.rateLimit) || 0,
            },
          },
        }),
      "Agent 已登记",
    ),
  );
  view.querySelectorAll("[data-agent-visibility]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const agent = state.data.agents.find((a) => a.agentId === btn.dataset.agentVisibility);
      if (!agent) return;
      const order = ["private", "team", "public"];
      const next = order[(order.indexOf(agent.visibility) + 1) % order.length];
      run(
        () =>
          api(`/agents/${encodeURIComponent(agent.agentId)}`, {
            method: "PATCH",
            body: { visibility: next },
          }),
        `已改为 ${next}`,
      );
    }),
  );
  view.querySelectorAll("[data-agent-delete]").forEach((btn) =>
    btn.addEventListener("click", () => {
      if (!window.confirm("移除本机 agent？")) return;
      run(() => api(`/agents/${encodeURIComponent(btn.dataset.agentDelete)}`, { method: "DELETE" }));
    }),
  );
}

// ----------------------------------------------------------------- approvals
function renderApprovals(view, data) {
  view.innerHTML = `
    <div class="card"><h3>待处理审批</h3>
      ${
        data.approvals
          .filter((a) => a.status === "pending")
          .map(
            (a) => `
        <div class="card" style="margin-bottom:8px">
          <h3>${esc(a.kind)} · ${esc(a.agentId)}</h3>
          <div class="muted">请求者：${esc(a.requester)} · 房间：${esc(a.roomId ?? "—")} · ${new Date(a.createdAt).toLocaleString()}</div>
          <p>${esc(a.summary)}</p>
          <div class="row">
            <button type="button" data-approval="approve" data-id="${esc(a.id)}">批准</button>
            <button type="button" class="danger" data-approval="deny" data-id="${esc(a.id)}">拒绝</button>
          </div>
        </div>`,
          )
          .join("") || '<p class="muted">没有待审批请求</p>'
      }
    </div>
    <div class="card"><h3>审批记录</h3>
      <ul class="list">${
        data.approvals
          .filter((a) => a.status !== "pending")
          .map(
            (a) =>
              `<li><span class="badge ${a.status === "approved" ? "ok" : "warn"}">${esc(a.status)}</span> ${esc(a.agentId)} · ${esc(a.kind)} · ${esc(a.requester)} <span class="muted">${new Date(a.decidedAt ?? a.createdAt).toLocaleString()}</span></li>`,
          )
          .join("") || '<li class="muted">暂无</li>'
      }</ul>
    </div>
  `;
  view.querySelectorAll("[data-approval]").forEach((btn) =>
    btn.addEventListener("click", () =>
      run(
        () =>
          api(`/approvals/${encodeURIComponent(btn.dataset.id)}/decide`, {
            method: "POST",
            body: { approve: btn.dataset.approval === "approve" },
          }),
        "已处理",
      ),
    ),
  );
}

// -------------------------------------------------------------------- guests
function renderGuests(view, data) {
  const orgOptions = data.orgs.map((o) => `<option value="${esc(o.orgId)}">${esc(o.name)}</option>`).join("");
  view.innerHTML = `
    <div class="card"><h3>授权 Guest（必须实名公钥）</h3>
      <form id="guest-grant" class="inline">
        <input name="publicKey" placeholder="访客 master 公钥 PEM" style="min-width:280px" required />
        <input name="displayName" placeholder="显示名" />
        <select name="orgId">${orgOptions}</select>
        <button type="submit">授权</button>
      </form>
      <p class="muted">实验功能：仅完成签名登录验证，scope 授权尚未接入业务访问；不提供匿名 guest。</p>
    </div>
    <div class="card"><h3>已授权 Guests</h3>
      <ul class="list">${data.guests.map((g) => `<li><strong>${esc(g.displayName || g.userId)}</strong> <span class="muted">${esc(g.userId)} · scope ${esc(JSON.stringify(g.scope))}</span> <button type="button" class="danger" data-guest-revoke="${esc(g.userId)}">撤销</button></li>`).join("") || '<li class="muted">暂无</li>'}</ul>
    </div>
  `;
  bindForm(view, "#guest-grant", (v) =>
    run(
      () =>
        api("/guests", {
          method: "POST",
          body: {
            publicKey: v.publicKey,
            displayName: v.displayName,
            scope: { orgIds: v.orgId ? [v.orgId] : [] },
          },
        }),
      "已授权 guest",
    ),
  );
  view
    .querySelectorAll("[data-guest-revoke]")
    .forEach((btn) =>
      btn.addEventListener("click", () =>
        run(
          () => api(`/guests/${encodeURIComponent(btn.dataset.guestRevoke)}`, { method: "DELETE" }),
          "已撤销",
        ),
      ),
    );
}

// --------------------------------------------------------------------- audit
function renderAudit(view, data) {
  view.innerHTML = `
    <div class="grid">
      <div class="card"><h3>本机审计摘要</h3>
        <pre>${esc(JSON.stringify(data.auditSummary, null, 2))}</pre>
      </div>
      <div class="card"><h3>备份 / 恢复</h3>
        <div class="row">
          <button id="export-btn" type="button">导出备份（不含身份私钥）</button>
        </div>
        <form id="import-form" class="inline" style="margin-top:8px">
          <input type="file" id="import-file" accept="application/json" />
          <button type="submit">导入备份</button>
        </form>
        <pre id="backup-result"></pre>
      </div>
    </div>
  `;
  const download = async () => {
    const headers = {};
    const token = decToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`/api/dec/export`, { headers });
    if (!res.ok) throw new Error(`export failed: ${res.status}`);
    const body = await res.json();
    const blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `agent-im-backup-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  view.querySelector("#export-btn").addEventListener("click", () => run(() => download(), "导出完成"));
  bindForm(
    view,
    "#import-form",
    async () => {
      const file = view.querySelector("#import-file").files?.[0];
      if (!file) {
        toast("请选择备份文件");
        return;
      }
      let backup;
      try {
        backup = JSON.parse(await file.text());
      } catch {
        toast("备份文件不是合法 JSON");
        return;
      }
      const result = await run(() => api("/import", { method: "POST", body: backup }), "导入完成");
      if (result) view.querySelector("#backup-result").textContent = JSON.stringify(result, null, 2);
    },
    { onError: (err) => toast(String(err?.message || err)) },
  );
}

document
  .getElementById("sync-btn")
  .addEventListener("click", () => run(() => api("/sync", { method: "POST", body: {} }), "同步完成"));
document.getElementById("refresh-btn").addEventListener("click", () => {
  load()
    .then(() => toast("已刷新"))
    .catch(showError);
});

load().catch(showError);
