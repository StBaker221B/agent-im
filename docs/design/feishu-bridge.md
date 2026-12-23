# 飞书 ↔ Agent IM 双向桥接设计（R-EXT-FEISHU-01，2026-12-23）

## 目标
飞书消息触发 Agent IM 内的群组/Agent 工作，任务/对话结果回到飞书；支持人类在飞书侧发起、Agent IM 侧人类/Agent 协作、结果回到原飞书会话/线程。

## 路线评估
- **路线 A：Hermes 作为外部 Agent/传声筒**：Hermes external driver 接入 Agent IM（MCP/CLI），同时对接飞书机器人事件；实现快、复用 Hermes 的飞书工具，但链路依赖 Hermes 进程/配置。
- **路线 B：Agent IM 原生飞书适配器**：在 Agent IM 内新增 Feishu connector（长连接/事件回调→内部消息、结果回写），不依赖 Hermes，但要实现飞书鉴权/事件/卡片/重试等 SDK 细节；长期更可控。
- 建议：先用路线 A 验证端到端价值（飞书消息→Agent IM→群 agent 协作→结果回飞书），同时保留路线 B 作为正式形态评估；两条路线共享下面映射与安全规则。

## 核心映射与流程
- 飞书 chat/thread ↔ Agent IM room/thread；飞书 user/open_id ↔ Agent IM 人类或外部身份；飞书 bot mention/text ↔ Agent IM 消息与 @agent；任务结果/长文本按飞书消息或卡片回写；附件/图片双向转存并受大小/类型限制。
- 入站：飞书事件验签/去重（event_id/message_id）→ 解析身份与权限（租户/群绑定）→ 以对应身份投递到 Agent IM room（触发 agent 唤醒）；出站：监听目标 room 的 final/decision/任务完成事件→ 映射回飞书 thread；支持人工审批/确认卡片（可选）。
- 长连接/回调必须幂等、可重放、有 backoff/限流；Agent IM 重启/断线后按游标/消息 ID 补收；敏感内容脱敏审计，不把 token/secret 写日志。

## 安全与权限
- 飞书租户/群与 Agent IM 组织/房间绑定表仅管理员配置；外部消息不能越权触发未授权房间/agent；只允许受信租户/用户；机器人凭据放 secret store；输出过滤密钥/内部路径（按需）。
- 防止环路：机器人自身消息不回环、同一 message_id 只处理一次；跨系统 mention 防重复触发；速率限制与内容长度上限。

## 验收
1. 飞书测试群 @机器人 一条消息 → Agent IM 指定房间创建消息并唤醒 agent → agent 回复回写飞书 thread（含中英文/多行/附件）。
2. 任务/自动化触发的结果同样回写；重复事件去重；断线重连补收；越权群/用户拒绝并审计。
3. Hermes 路线与原生路线至少一条完成真实 E2E；记录配置步骤与运维命令（不写密钥）。
