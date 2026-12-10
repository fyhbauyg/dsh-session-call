# dsh-session-call — 跨会话 AI 通话通道

会话 A 主动向会话 B 发起呼叫：**振铃 → 接听/拒接 → 通话中互发消息 → 挂断**，
并且呼叫/接听/消息/挂断都是**推送到对方会话的信号**，不是写个文件等对方下次来读。

给定被叫的 sessionId，呼叫方可以让对方**在下一轮收到一条真消息**（`followup`）或
**在当前轮的下一个 step 收到**（`steer`，需被叫方 `wakePolicy` 允许）。

> **状态**：模型平面（7 个 tool）已完成并实测；人侧 GUI 振铃横幅**未验证可用、默认不加载**（见 §4）。

文档：

- `DESIGN-RESEARCH.md` — DSH 运行时 10 项跨会话原语的判定，带 `文件:行号` 证据。
- `DESIGN.md` — 协议规格、状态机、tool 契约、边界与补偿、A1–A12 验收标准。

## 1. 核心命题：为什么这不是"读记忆"

> 写同一个文件只是"读记忆"，不是沟通。难点是信令——**被呼叫方怎么知道有人在呼我。**

本实现用 `DESIGN.md §0` 的判据自证：

| 事件 | 谁决定到达时间 | 机制 |
|---|---|---|
| RING（被叫知道被呼） | **呼叫方**，入队即达 | `sessionController.resolveAgent(B)` → `agent.followup(RING)`（`wakeDriver` 真唤醒空闲会话）+ Host→Client `call/state` 即时振铃 |
| CONNECTED / MSG / HANGUP | **对端**，每次动作即达 | 同上：`followup` 进对端下一轮 inbox + UI 平面事件 |

`session_search`、共享文件、事件回放、`inject()` 一律**不承载信令**（`§1.4` 禁用清单）；
共享 `storageDomain` 只用于崩溃后重建状态并**补发 wake**。

## 2. 安装（不改任何既有插件与 profile 条目）

两个硬性前置（踩过坑，写在这里免得重犯）：

- `Config` 必须是 **Standard Schema**：用 `@deepseek-ai/schemastery` 的 `z.object(...)` 导出，并把该包写进
  `dependencies`。Cordis 用 `Config["~standard"].validate(rowConfig)` 校验行配置；裸 JSON Schema 会让条目
  以 `Cannot read properties of undefined (reading 'validate')` 拒绝激活（工具注册了、服务却查不到）。
- 服务必须 `ctx.provide('sessionCall', service)` 一次性声明+赋值，并保存返回的 disposer 在卸载时回收。
  `provide(name)` 只声明、再在别处 `ctx.set` 会让 `ctx.get('sessionCall')` 长期是 `undefined`。

```yaml
# cordis.patch.yml（本包自带）
- insert:
    - id: session-call
      name: dsh-session-call
```

`package.json` 已声明 `dsh.bundle.patch` 与 `dsh.client`；启用方式与其它 bundle 相同
（新增独立条目，**不改动** `dsh-message-edit` / `dsh-prompt-edit-src` 的任何键）。
插件不 monkey-patch `sessionController` / `Agent`，不写任何一方会话日志（零 `Session.append`）。

## 3. 七个 tool（模型平面）

所有 tool 的身份来自 `ctx.agents.currentInitiator()`，**没有 `from` 参数**，模型无法冒充他方。

| tool | 输入 | 输出 |
|---|---|---|
| `call_sessions` | — | `{sessions:[{sessionId,title,running,agentAvailable,idleMs?}]}`（排除自己） |
| `call_status` | `{sessionId?, runningOnly?}` | `{wakePolicy, …}` + 单个会话或列表：`busy/running/agentAvailable/idleMs/archived/pendingCall`；`busy:true` 表示**拨了会振铃，但对方要跑完当前这一轮才会应答**；`wakePolicy` 见 §11 |
| `call_dial` | `{to, offer?}` | `{callId, state:"ringing", ringExpiresMs, peer:{sessionId,title,busy}}` |
| `call_answer` | `{callId, decision:"accept"\|"reject", reason?}` | `{callId, state, alreadyApplied?}` |
| `call_send` | `{callId, text, steer?}` | `{messageId:"<callId>:<seq>", seq, at, delivery:"model+ui", steer?}`；`steer:true` 请求打断对方当前轮，实际是否生效看返回的 `steer`（见 §11） |
| `call_list` | `{callId?, markRead?}` | 摘要数组 / 单通完整记录（含 `messages`） |
| `call_hangup` | `{callId, reason?}` | `{callId, state:"ended", outcome, alreadyApplied?}` |

错误码：`CALL_TARGET_UNKNOWN` / `CALL_TARGET_SELF` / `CALL_TARGET_ARCHIVED` /
`CALL_NOT_FOUND` / `CALL_INVALID_STATE` / `CALL_DENIED` / `CALL_SEND_TOO_LARGE` /
`CALL_INVALID_ARGS` / `CALL_DELIVERY_FAILED`。

被叫方的模型收到的是普通 user 消息，机器可读前缀 + 处理指引：

```
[session-call] RING callId=call-<uuid> from=session-A|客服前台 expiresAt=<iso>
你正在被呼叫。发起方留言：<offer>
处理方式：调用 call_answer({callId, decision:"accept"|"reject"}) 接听或拒接；
或在 GUI 振铃横幅点击。当前状态以 call_list({callId}) 为准（可能已被他人接听或超时）。
```

## 4. 人侧平面（GUI 振铃）—— **当前未启用**

这个插件的定位是**给 AI 用的跨会话通道**：拨号、接听、插话、收发全部走 7 个 tool，不依赖任何界面。
人侧振铃横幅（GUI）**尚未在真实界面上验证成功**，因此 `package.json` 里**不再声明 `dsh.client`**，
浏览器端半（`client.js`）保留在仓库里但不会被加载。

已确认的三个失败点（记录在此，供以后重做时避开）：

1. **`dsh.client.inject` 曾经是空数组** —— 客户端拿不到 `@deepseek-ai/dsh-api-remotes` 提供的 `remote`，
   `ctx.remote.$mount()` 无从调用。任何要调 remote 面的 Client 半都必须在 `dsh.client.inject` 里声明它。
2. **振铃横幅曾挂在 root-scope slot**（`shell.overlay`）—— root 作用域的 slot 不传 `sessionId`，
   `noteSession(undefined)` 直接返回，轮询永不启动。已换成 session 作用域的 `conversation.input.overlay`。
3. **`ctx.inject(["remote.sessionCall"], …)` 这个依赖永不满足** —— `remote.sessionCall` 是 `$mount` 之后
   发布的普通属性，不是 Cordis 服务键。必须用 `ctx.get("remote.sessionCall")` 直接读（能正常工作的
   `dsh-message-edit` 就是这么写的）。

修完以上三点后 slot 注册成功（`session-call-ring` 在 `conversation.input.overlay` 里 `active:true`），
但**横幅在真实界面上仍未出现**，根因未定位。要么继续查（需要浏览器控制台配合），要么接受现状：
模型平面完整可用，人侧平面留作未完成项。

> 结论：**不要依赖任何 UI 提示判断通话是否存在**。唯一权威是 `call_list` 与 `call_status`。

## 5. 状态机、超时与配置

`dialing → ringing → active → ended{outcome}`；`ringing` 先到先得，重复动作幂等返回 `alreadyApplied`。

| outcome | 触发 |
|---|---|
| `rejected` | 被叫拒接（或 ringing 期被叫挂断，reason 默认 `callee-hangup`） |
| `missed` | RING 超时无人接（Host 定时器；此后 `answer` 返回 `CALL_INVALID_STATE`） |
| `hangup-by-caller` / `hangup-by-callee` | 任一方挂断（ringing 期呼叫方挂断 = 取消） |
| `peer-lost` | 对端 Agent 销毁（`agent/disposed`）。**实现扩展**：`ringing` 期也包括，
避免留下一个永远无法接听的空呼叫与一个活着的定时器 |

| 参数 | 配置键 | 默认 |
|---|---|---|
| `ringTimeoutMs` | `session-call.ringTimeoutMs` | `120000`（下限 10000 / 上限 600000） |
| `retentionDays` | `session-call.retentionDays` | `7` |
| `notifyMode` | `session-call.notifyMode` | `"quiet"`（`quiet` / `wake-all` / `off`） |
| `wakePolicy` | `session-call.wakePolicy` | `"always"`（`always` / `queue`，见 §11） |
| `MSG_MAX_CHARS` / `MSG_KEEP` / `RING_RESEND_MAX` | 常量 | `4000` / `200` / `2` |

崩溃恢复（`§1.3 边界 5`）：`ringing` 且未确认送达的 RING 重发一次（同 `callId`/`expiresAt`）；
已过期则判 `missed` 并通知呼叫方；`active` 保留并标记 `recovered:true`，双方可继续 `send/hangup`。

诊断：`sessionCall.state(sessionId)` 的返回值里带 `storageMode`（`domain` / `memory`），UI 与测试都能据此
判断"这次运行到底有没有真落盘"；`createStorage()` 也对外提供 `mode()`，Host 侧日志与 `state()` 用的是同一来源。

存储域名是 **`session_call`**（合法标识符）——`storageDomain.open({name})` 拒绝 `session-call` 这种带连字符的
名字；连字符只保留在事件名前缀与人类可读文案里。`storageDomain` 不可用或 `open` 失败时**不会静默降级**：
会 warn 出"记录只存内存、崩溃恢复失效"，因为安静的降级会让重启丢通话看起来一切正常。真实后端的落盘/恢复
由 `test/call-lifecycle.mjs` 的 `persistence round-trip` 段覆盖（文件后端 + 新进程视角重建 hub）。

## 6. 已实现的边界与补偿

| 边界 | 实现 |
|---|---|
| 被叫 mid-turn，`next-turn` 插队不了 | UI 平面即时振铃；模型下一轮用 `call_list` 补齐（工具描述内建 catch-up 规则）；RING 超时兜底 |
| 冷会话 | `resolveAgent` 先 resume 再 `followup` |
| 归档目标 | `dial` 前预检 → `CALL_TARGET_ARCHIVED`，不建记录、不启定时器 |
| **对方不可主动唤醒** | 模型平面失败但 UI 平面**真实到达**时呼叫**保留**：人可接听，模型经 `call_list` 补课；**两个平面都到不了**才回滚记录并抛 `CALL_DELIVERY_FAILED`。UI 平面的"到达"取 `service.emit()` 返回的订阅者数，不是"调用过 push" |
| 崩溃 | 见 §5 恢复规则 |
| 唤醒 ≠ 立刻处理 | 一切状态以 `call_list` 为准，信令文本只承载唤醒与摘要 |

## 7. 测试

测试不需要任何 `@deepseek-ai/*` 依赖（`index.js` 只有动态 import，行配置是本地 Standard Schema）；
真实 Host 的 probe 需要 `@deepseek-ai/schemastery` 等运行时包，**在 `.verify/` 侧准备**（本仓库把应用
`node_modules` 链接到 `.verify/plugin`、`.verify/cfgonly`），插件目录内不留任何指向工作区外的链接。

```bash
node --check index.js      # 语法
node --check client.js
node test/smoke.mjs        # 结构 + 6 tool 契约 + Client 平面（振铃/未读/无泄漏）
node test/call-lifecycle.mjs  # 状态机全路径 + 边界 + 无残留
```

- `smoke` 断言：包结构/入口/patch；6 个 tool 的必填参数、输出 schema/render、
  **工具没有 `from` 参数且身份取自运行时**、无身份时 `CALL_DENIED`；
  真实 `client.js` 被打包器同款方式装载（`window.__ModuleLoader__` + `require` 桩），
  断言 `call/state(ringing)` 推送 → 横幅出现（标题/留言/倒计时）→ 接听/拒接按钮触发 Host 动作；
  未读数、消息顺序、`markRead`、未知 callId 丢弃；卸载后订阅归零。
- `call-lifecycle` 断言：`dial→ring`（RING 文本内容、双平面推送、定时器）、
  `accept→active→双向有序消息→hangup`（seq 单调、对端唤醒、UI 事件顺序）、
  拒接、取消、被叫 ringing 期挂断、超时 `missed`、晚接被拒、
  未知/自己/归档目标、**对方不可主动唤醒**（含双平面均失败时回滚）、
  参与者鉴权、消息上限与 `MSG_KEEP` 裁剪、`peer-lost`、崩溃恢复、幂等，
  以及**无残留**：结束/卸载后无定时器、无 pending、无订阅者。

## 8. 明确未验证（诚实边界）

- **人侧 GUI 平面未验证可用**（见 §4）：`dsh.client` 已从 `package.json` 移除，浏览器端半不加载。
  Host 侧 `lib/typert.host.js` 用运行时 `validateTypertManifest` 验证通过，`sessionCall` 服务正常激活；
  但"浏览器能否真的调到它并在界面上画出振铃横幅"**没有成功验证过**。不要再把它当成可用功能。
- `wakePolicy: "queue"` 只有离线测试覆盖，未在活体部署里跑过（要改配置 + 重启才能测）。

1. `sessionController.prompt()` 进程内 `@Remote` 语义未实测 —— 默认走 `resolveAgent + followup`
   （`dsh-schedule` 与 `commands.ts` 生产同款组合）。
2. 源码副本与 `app.asar` 未逐字节比对。
3. Client slot 名与 transport（`§6-3`）：slot 注册做了探测与降级，真实 profile 内需实测。
4. 归档会话在 `sessionController` 侧的行为未实测 —— 预检是本插件的本地防御。
5. `agent/disposed` 触发时机：正常挂断已先行迁移到 `ended`，不会误触发 `peer-lost`
   （`handleDisposed` 只处理 `ringing`/`active`）。

## 9. 通知策略（`notifyMode`）

早期版本对每个信号都 `followup(wakeup:true)`，一通 3 条消息的电话会唤醒对方（和呼叫方）**五六次**，
每次都开一整轮、按整份上下文计费。现在默认 `quiet`：

| 信号 | `quiet` | `wake-all` | `off` |
|---|---|---|---|
| `RING`（被叫） | 唤醒 | 唤醒 | 不唤醒 |
| `MSG`（通话中） | 唤醒，但 连续消息按 **1.5s 滑动窗口**合并成一次（每次新消息把截止时间往后推，最长 6s） | 每条唤醒一次 | 不唤醒 |
| `CONNECTED` / `HANGUP` / `MISSED` | **不唤醒**（记录 + UI 平面） | 每条唤醒一次 | 不唤醒 |

状态通知不唤醒时，对方的模型会在自己下一次自然轮次通过 `call_list` 看到全部记录（catch-up 规则）。
`off` 完全依赖 UI 平面，适合"只让人接电话、不让模型被打断"的用法。
端点不可达时错误码分开：`CALL_TARGET_UNRESUMABLE`（会话无法再 resume）与
`CALL_TARGET_NO_PLANE`（会话还在，但既没模型可唤、也没客户端在听）。

## 10. 忙碌被叫的振铃续期

被叫会话正在跑自己那一轮时，RING 只能排在那一轮之后——对方的模型还没看到来电，固定的 120 秒窗口就已经到期，通话会被判 `missed`（真实测试里连续两次这样丢掉通话）。现在：

- 窗口到点时若被叫仍 `running`，通话**自动续期**一个窗口（`ringExtensions+1`、`ringExpiresAt` 顺延），并给呼叫方推一次 `call/state(ringing, extended)`；
- 最多续 `RING_EXTEND_MAX`（默认 4）次，之后仍忙才判 `missed`——真正没人接的电话依然会结束；
- 拨号前可用 `call_status({runningOnly:true})` 先挑空闲会话，`call_dial` 也会返回 `peer.busy`。

## 11. 插话与打扰策略（`steer` / `wakePolicy`）

运行时有两种投递语义（`dsh-agent-loop/src/agent.ts:180-186`）：

| | `followup`（默认） | `steer`（插话） |
|---|---|---|
| 落点 | `next-turn`：等对方**整轮跑完** | `next-step`：对方**下一个 step 就看到** |
| 对方空闲时 | 第 1 步取走 | 第 1 步取走（**无差别**） |
| 对方忙碌时 | 可能等十几分钟 | 下一个 step |
| 是否打断 | 否 | **否**——当前轮继续，只是追加输入 |

`claim()` 总是先清空 `next-step`，所以 `steer` 在空闲会话上不会丢、也不会慢；
轮次想结束时若 `next-step` 还有消息，会多跑一步（`agent.ts:402`），不会漏。

**紧急度是消息的属性，打扰许可是接收方的属性**——所以两者分开：

- 发送方：`call_send({steer: true})` **请求**插话（默认 `false`，礼貌优先）
- 接收方：`session-call.wakePolicy` **决定**是否允许
  - `"always"`（默认）—— 收下请求，走 `steer`
  - `"queue"` —— 一律降级为 `followup`，绝不打断
- `RING` 天然紧急，**总是请求**插话（对方必须在窗口过期前知道有来电）；
  但 `wakePolicy: "queue"` 同样会把它降级
- 拨号前 `call_status` 会报 `wakePolicy`，**不用拨了才知道被拒**
- 被降级时 `call_send` 返回 `steer: false`，调用方立刻知道没插上

合并批次（§9）里**只要有一条要求插话，整批就插话**——紧急度取最大。

为什么需要这条：跨会话场景里对方几乎总在忙（他是项目主人，他在跑自己的活）。
没有 `steer`，问题排到"下一整轮"可能等十几分钟；但没有 `wakePolicy`，
`steer` 就是发送方单方面骚扰。两者必须一起做。

> 注：`wakePolicy` 是**部署级**的（一个 Host 一个策略，和 `notifyMode` 一样）。
> 逐会话的免打扰需要自己的存储，刻意没有隐含实现。

## 12. 版本记录

### 0.2.0 — 拨号可信、不再误建会话

三处缺陷都来自真实使用（给多个会话群发同一句话）：

| 问题 | 现象 | 修法 |
|---|---|---|
| 空会话被"拨活" | 对一个从未使用过的会话 `call_dial`，Host 会为它 `resolveAgent()` 建出 agent，于是这通"电话"在界面上表现为**新生成了一个会话**，还开始执行毫无意义的任务 | `dial` 预检 `blank: true` → `CALL_TARGET_BLANK`；确需创建时显式传 `allowBlank: true`（`service.dial` 同步透传） |
| 拨号无投递证据 | `state: "ringing"` 只说明**发起成功**，不说明对方看到。要等 120 秒超时变成 `missed` 才知道没送到 | 返回 `delivery: {model: "inbox"|"none", client: boolean}` |
| 拨前不知能否送达 | 只能看到 `agentAvailable`，无法回答"我这通电话会不会落地" | 每会话新增 `reachable` / `clientLive`，`counts` 新增 `reachable` |

用法变化：**群发前先看 `call_status().counts.reachable`，只对 `reachable: true` 的会话拨号。** 分子里没有活 agent 又没有客户端页面的会话，拨了只会白等 120 秒。

### 0.1.0 — 首个可用版本

模型平面 7 个 tool 完成并实测：`call_sessions` / `call_status` / `call_dial` / `call_answer` / `call_send` / `call_list` / `call_hangup`，
含 `steer` 插话、`wakePolicy` 接收方把关、quiet 合并通知、忙碌振铃续期、崩溃恢复。
人侧 GUI 振铃横幅未验证可用、默认不加载（见 §4）。
