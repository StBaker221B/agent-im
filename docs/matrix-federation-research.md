# Matrix/Tuwunel 去中心化路线研究

简体中文 | [English](en/matrix-federation-research.md)

> 分支：`research/matrix-federation`（从 `main` 切出）。与 `feat/decentralized-org` 的自研事件同步路线并行评估，暂不合并。

## 1. 目标

评估“每台个人主机内嵌/连接 Tuwunel，通过 Matrix 联邦承载房间与消息，再叠加组织账本/任务/Agent 策略”的可行性，与自研轻量协议路线做对比。

## 2. Matrix/Tuwunel 能直接提供的

- 成熟的房间事件 DAG、成员权限、历史同步、断线重连、回执、媒体（mxc）、E2EE（Megolm）语义；
- 原生 homeserver 联邦：只向房间成员所在 homeserver 复制事件，符合“不相关房间不同步”；
- 现成客户端/服务端 API，长期维护成本低于自建房间/同步协议；
- 仓库已有 `scripts/setup-node-federation.mjs` 生成配置/证书计划，双 Tuwunel 局域网双向联邦已验证可行。

## 3. 仍需自研的层（Matrix 非原生）

- 组织/tenant 账本、admin 多数签名、邀请/加入/退出/解散；
- host 发现（UDP 组播）、host 认证、成员目录、public/team Agent 目录、visible/grant 规则；
- 液态组织任务 DAG、任务 authority、claim/lease、审批策略、workspace root；
- guest 授权、host 主权边界、审计/用量摘要。

## 4. 关键工程问题

1. **`server_name` 不可变**：现有单机实例用 `localhost`，已写入数据库，不能原地改成节点域名；新节点必须从首次启动生成稳定 `server_name`。
2. **局域网 DNS**：Tuwunel 不读 `/etc/hosts`，需要可控 DNS（本地 DNS 服务 / overlay DNS），否则联邦解析不到其他节点。
3. **TLS/证书**：联邦走 HTTPS/8448（或配置端口），需要私有 CA 分发/信任/轮换；需要自动生成并分发到组织成员。
4. **发现到联邦地址**：UDP 发现得到 host endpoint 后，需要把节点 `server_name` 映射到可路由 IP/端口，并处理多网卡（192/172/VM 桥接）和主机 IP 变化。
5. **主机离线/休眠**：笔记本 host 离线时其 homeserver 不可达，其他节点投递需 Matrix 重试/远端重发；个人主机可靠性与服务器不同。
6. **资源与运维**：每台员工电脑跑一个 homeserver 的 CPU/内存/磁盘、升级、备份、防火墙、证书；公共部署另需 Tailscale/WireGuard/中继。
7. **老数据迁移**：旧 Matrix 房间/账号要从 `localhost` 迁到新 server_name，无法直接原地改，需要导出/导入或桥接/双身份过渡。

## 5. 候选架构

```
每台 host：
  Web UI + 控制面（组织账本/目录/任务/Agent 执行）
  + 内嵌 Tuwunel（唯一 server_name，绑定 overlay/LAN 地址）
  + 自研 host 网络（UDP 发现、组织账本、任务/事件同步）
        │ Matrix Client-Server API           │ 自研 peer HTTP
        ▼                                    ▼
  Matrix 联邦房间/消息/E2EE          组织账本、目录、任务 DAG、审批
```

- 房间/消息/媒体优先走本地 Tuwunel + Matrix 联邦；
- 组织/租户/任务/Agent 目录继续走自研同步（或自定义 Matrix 事件，但会受房间成员边界限制）；
- 旧单控制面模式保留，提供数据导出/导入迁移路径。

## 6. 首轮 Spike 清单

- [ ] 用 `scripts/setup-node-federation.mjs` 为两台 host 生成独立 `server_name`、私有 CA、TLS 配置；
- [ ] 验证自动发现 → host 证书信任 → 联邦房间邀请/双向消息/离线补同步；
- [ ] 验证多网卡/虚拟机桥接下的 DNS 映射与防火墙配置；
- [ ] 测量每节点空载内存/磁盘/启动时间与证书更新流程；
- [ ] 验证从旧 `localhost` 单控制面实例导出房间/账号到新 host 的方案；
- [ ] 评估与自研组织账本/任务 DAG 的接口边界。

## 7. 当前倾向（待 spike 数据确认）

- 如果目标是**长期生产级 IM + 完整房间能力/E2EE/多端**：Matrix/Tuwunel 作为消息底座更好，但必须接受每台 host 运行 homeserver 与 DNS/TLS/overlay 运维复杂度；适合通过 VPN/overlay 或统一内网 DNS 解决可达性。
- 如果目标是**零基础设施、员工电脑即装即用、局域网自组网优先**：自研轻量协议更轻、安装包无需 homeserver，但需要继续补齐增量同步、认证、E2EE、故障恢复等能力。
- 两条分支并行做对比验证后再定主线。
