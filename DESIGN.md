# DSH 跨会话通话协议规格（t2 · DESIGN）

面向实现者的协议规格。依赖 t1 调查报告 `dsh-session-call/DESIGN-RESEARCH.md`（下称"研究报告"），
其 `文件:行号` 证据根目录为本机安装的可读解包副本：

```
<DSH_INSTALL>\
```

本规格中所有 `文件:行号` 沿用同一根目录与写法（如 `dsh-agent-loop/src/agent.ts:171-190` 即
`node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:171-190`）。t2 已抽查复核：
`agent.ts:171-190`、`commands.ts:321,373-374`、`dsh-schedule/src/runtime.ts:31` 与原文一致。

---

## 0. 核心命题与"信令 vs 读记忆"判据

用户原话：**写同一个文件只是"读记忆"，不是沟通——真正的难点是信令：被呼叫方如何知道自己正在被呼叫。**

本协议采用如下判据区分两者（全文适用）：

> **信令判据**：一次跨会话投递只有当它 (a) 把一条**新消息**放入目标会话的 inbox 并
> **触发 `wakeDriver()`**、使目标会话产生一次新的模型轮次，或 (b) 驱动目标会话的 **GUI 实时
> 渲染**（不经模型）时，才算"沟通"。任何"把状态写进共享存储/文件，等对方下次读取"
> （含 `session_search`、共享文件、历史事件回放、日志追加）都只是读记忆，**本协议禁止其作为信令手段**。

理由：读记忆的到达时间取决于对方**下一次主动读取**，无法回答"他怎么知道我要跟他发起通话"；
信令的到达时间由投递方决定（入队即达 UI 平面，唤醒即达模型平面）。

---

## 1. 信令机制选型

### 1.1 首选方案（双平面信令）

被呼叫方"如何知道有来电"分两个平面，**两个平面都由投递方主动驱动**，缺一不可：

**模型平面（唤醒对方 AI）——首选：`sessionController.resolveAgent(B)` → `agent.followup(来电信令)`**

- `followup(input) = send(input, 'next-turn', true)`，`send` 末尾 `if (wakeup) this.wakeDriver(...)`
  ——**空闲会话会被真正叫醒并开始一轮模型调用**：`dsh-agent-loop/src/agent.ts:171-190`（`wakeDriver`
  在 `:177`；t1 §2.1 判定"核心可行"）。
- 冷会话（未存活 Agent）由 `resolveAgent` 自动 resume、并发去重：`dsh-api-session-controller/src/agent.ts:146-169`
  （t1 §2.2）。
- 等价的推荐封装：`sessionController.prompt()`，其内部就是
  `resolveAgent(request.sessionId)`（`dsh-api-session-controller/src/commands.ts:322`）+
  `agent.followup(message)`（`commands.ts:373-374`；t1 §2.2），与 GUI 发消息同路，自带
  `requestId` 幂等（`commands.ts:323`、`:377`；t1 §2.2）。**首选封装为 `prompt()`，退路为
  `resolveAgent + followup` 直调**（见 §6 未验证项 1）。
- 振铃、接听确认、通话内消息、挂断通知**全部走这一条**；`inject()`（不唤醒，
  `dsh-agent-loop/src/agent.ts:188-190`、`practices.md:29`）**只用于附加上下文，永不承载信令**。

**人侧平面（GUI 振铃）——首选：插件自己的 Client 半 + Host 状态直推**

- DSH 没有原生未读/角标：`dsh-api-session-controller/src`、`dsh-client-ui-session/src` 全目录
  `unread|Unread` 0 匹配；侧栏 badge 只有 brand/version（`dsh-client-ui-sidebar/src/client/SidebarRoot.tsx:48-54,302`；
  t1 §2.6）。
- 因此振铃横幅、通话芯片、未读数**全部由本插件 Client 半注册 slot 提供**（slot 候选见 §4.2），
  由 Host 通话状态机直接驱动。**该平面不经模型、不经对方轮次**——即使被叫方 AI 正在长轮次
  运行，人也能及时看到来电并点击接听/拒接（这是对模型平面延迟的核心补偿，见 §1.3）。
  该通道的时延是**有界轮询**：有 pending 呼叫时 800ms 一次、空闲 5s 心跳、slot 首次渲染立即一次
  （§4.1 定稿）；对"人能看到来电"够用，但它不是推送，别按毫秒级理解。

### 1.2 被否/降级的备选——逐条回应 t1 判定表（10 项全覆盖）

| t1 判定表项 | 本协议处置 | 理由与出处 |
|---|---|---|
| 1 单插件实例服务所有会话 | **采用为架构前提** | 插件树按 profile 启动时组装一次、共享 context：`dsh/docs/architecture.md:9,15`；per-session 注册挂 `agent.ctx`（`practices.md:19`）。通话表以 `SessionId` 为键存宿主上下文。 |
| 2 `agent.followup()` 唤醒另一会话 | **✅ 首选信令载体** | `dsh-agent-loop/src/agent.ts:171-190`，`wakeDriver` 在 `:177`。 |
| 3 `agent.inject()` 静默注入 | **降级为"上下文补充"，禁作信令** | 不唤醒（`agent.ts:188-190`；`practices.md:29`、`dsh/docs/architecture.md:112`）——对方不被叫醒就不是沟通。 |
| 4 `sessionController.prompt()` 投递+唤醒+冷 resume | **✅ 首选封装** | `dsh-api-session-controller/src/index.ts:468-492` → `commands.ts:321`（`prompt`）→ `:322`（`resolveAgent`）→ `:373-374`（`steer/followup`）；冷 resume `src/agent.ts:146-169`；幂等 `commands.ts:323,377`。 |
| 5 `schedule` 跨会话投递 | **仅"预约/兜底呼叫"，禁作实时振铃** | 有固定投递间隔下限 `MIN_DELIVERY_INTERVAL_MS`（`dsh-schedule/src/runtime.ts:30-31`）+ durable task 与 reminder 包装（`runtime.ts:353`）；归档目标直接拒绝（`runtime.ts:429-431`）。实时振铃等不起。 |
| 6 `subagents.sendMessage()` | **不作地基**（同树时可作加速路径） | 鉴权仅限同一子代理树，两个顶层 root 互发抛 `UNAUTHORIZED`：`dsh-subagent/src/manager.ts:567-574`；投递本身同样是 `followup`（`manager.ts:656,686`）。任意两会话通话不能建在它上面。 |
| 7 事件总线（`session/event`、`agent/*`、`api-session/*`） | **只作观察面**（查 B 是否 running/入队），**不投递** | 事件是宿主进程内 emit 的观察流（研究报告 §2.5）；向总线"发消息给 B"无此语义。 |
| 8 GUI 未读/角标 | **不存在 → 插件自建 Client slot** | `api-session-controller/src`、`client-ui-session/src` 0 匹配；`SidebarRoot.tsx:302`（研究报告 §2.6）。 |
| 9 向目标会话日志写自定义事件 | **禁止** | `dsh-agent-preset/skills/dsh-doc/references/practices.md:21`：live `Session.append()` 无法设置 `ignorable`，未知事件会让会话日后打不开。信令状态只放插件自有存储。 |
| 10 `session_search` 类读历史记忆 | **明确排除（见 §1.4）** | 任务约定 + 本规格 §0 判据。 |

### 1.3 显式边界：能唤醒什么、不能即时唤醒什么，以及补偿（不得隐去）

**边界 1：空闲/冷会话可以被主动唤醒——这不是限制。**
`followup` 的 `wakeup=true`（`agent.ts:177`）会真正叫醒空闲会话；冷会话由 `resolveAgent` 先
resume（`dsh-api-session-controller/src/agent.ts:146-169`）。**本协议不存在"无法主动唤醒空闲会话"的问题**，
信令主路径成立（研究报告 §5.2 结论）。

**边界 2：正在运行（mid-turn）的会话无法被 `next-turn` 插队——有延迟。**
`followup` 目标是 `'next-turn'`（`agent.ts:180-182`）：若 B 当前轮正在生成，振铃/消息要等 B
**本轮结束**才进入其 prompt。`steer`（`next-step`，`agent.ts:184-186`）可插当前步，但打断
进行中的模型轮次代价高，**v1 不用 steer 承载信令**。
→ **影响**：模型平面感知延迟 = B 当前轮剩余时长（可能数十秒到数分钟）。
→ **补偿**（三层）：
  (a) **UI 平面即时**：振铃横幅/通话芯片由 Host 状态直推 Client，不经 B 的模型，人可立即接听/拒接；
  (b) **UI 即时、模型补课**：人在 B 模型未感知时接听/收到消息，B 的模型在**下一轮**开始时通过
      `call.list` 补齐通话状态与未读（工具说明内置"通话优先"提示，见 §4.1 catch-up 规则）；
  (c) **RING 超时保护**：来电在超时内无人接听（模型没轮到、人也没点）→ 判 `missed`，呼叫方收到
      `MISSED` 通知，不会永远挂着（超时参数见 §2.4）。

**边界 3：归档会话可能拒绝投递。**
`schedule` 对归档目标抛 `schedule/target-archived`（`dsh-schedule/src/runtime.ts:429-431`）；
`sessionController.prompt/resolveAgent` 对归档会话的行为**未实测**（见 §6-4）。
→ **补偿**：`call.dial` 前预检目标状态，失败返回明确错误码 `CALL_TARGET_ARCHIVED`，提示呼叫方
先取消归档或改用 GUI。

**边界 4：`prompt()` 进程内 `@Remote` 调用语义未实测。**
t1 §6-1：`index.ts:483-490` 会为非 owner 记录 principal，进程内直调是否与 Remote 调用完全同语义
（幂等键、principal）未验证。
→ **补偿**：实现时优先直调 `resolveAgent + followup`（该组合已被
`dsh-schedule/src/runtime.ts:352-367` 与 `commands.ts:321-374` 两处生产代码采用），或先做 A/B 实测
再定（见 §6-1）。

**边界 5：崩溃恢复。**
进程重启时在途信令可能丢失（RING 已建状态但未送达）。
→ **补偿**：通话状态持久化在 `storageDomain`（研究报告 §5.1），插件加载时恢复：`ringing` 且未确认
送达的 RING **重发一次**（上限 `RING_RESEND_MAX=2`，仍带原 `callId` 与 `expiresAt`，幂等）；
`active` 通话标记 `recovered:true` 保留，双方均可继续 `send/hangup`。

**边界 6：唤醒 ≠ 立刻处理。**
`wakeDriver` 后目标还需完成一整轮模型调用才会产生 `call.answer` 动作——**秒级到分钟级延迟是常态**，
协议以 UI 平面 + 超时兜底吸收，不要求模型平面实时。

### 1.4 禁用清单（显式声明）

以下手段**不得**作为信令（判定依据 = §0 信令判据）：

1. **`session_search` / `session_event_search` / 读历史会话记录**——回忆不是信令；
2. **共享文件 / 共享 storageDomain 键写入后等对方读取**——写记忆不是沟通；
3. **向目标会话日志 append 自定义事件**——被 `practices.md:21` 明令禁止且破坏会话可重开性；
4. **事件总线冒充投递**——只可观测（研究报告 §2.5）；
5. **`agent.inject()` 单独承载振铃/接听/挂断**——不唤醒（`practices.md:29`）。

共享存储在本协议中**仅允许**做两件事：(a) 崩溃恢复后重建状态并**补发 wake**（§1.3 边界 5）；
(b) UI 平面读取渲染。二者都不是"信令本身"。

---

## 2. 通话状态机与时序

### 2.1 状态定义与迁移表

每路通话一条记录，键 `callId`。状态：`dialing → ringing → active → ended`（`dialing` 为
dial 内部同步瞬态；`ended` 为终态，带 `outcome`）。

| 状态 | 含义 | 进入条件（触发者） | 离开条件（触发者） | 此状态允许的动作 |
|---|---|---|---|---|
| `dialing` | 寻址、建记录、准备信令 | A 调 `call.dial`（A 模型） | 成功→`ringing`（Host）；失败→抛错误码、不建记录（Host） | 无（同步瞬态） |
| `ringing` | RING 信令已入 B 的 inbox / GUI 已振铃 | `dial` 成功（Host） | ① `answer(accept)`→`active`（**B 模型或 B 侧人**）② `answer(reject)`→`ended(rejected)`（**B 模型或 B 侧人**）③ RING 超时→`ended(missed)`（**Host 定时器**）④ 调用方取消 `hangup`→`ended(hangup-by-caller)`（**A 模型或 A 侧人**） | `answer`、`hangup`（取消）、`list` |
| `active` | 已接通，双向消息中 | `answer(accept)`（B 模型或 B 侧人） | ① 任一方 `hangup`→`ended(hangup-by-caller/callee)`（**任一方模型或人**）② 对端会话销毁→`ended(peer-lost)`（**Host 监听 `agent/disposed`**，研究报告 §1） | `send`、`hangup`、`list` |
| `ended` | 终态 | 上述任一迁移 | 保留至 retention 过期（Host 定时清理） | 仅 `list` |

**`ended.outcome` 取值（含实现补充）**：`rejected`、`missed`、`hangup-by-caller`、`hangup-by-callee`、
`peer-lost`、`delivery-failed`。`delivery-failed` 只出现在 `dial` 回滚：两个平面都没把呼叫送达被叫时，
同步删除记录，并对**已经收到过 `call/state(ringing)` 的一侧**补推 `ended + delivery-failed`，
避免 UI 永远停在"呼叫中…"。

规则：
- **先到先得**：`ringing` 期的 `answer`/`hangup` 以**第一次状态迁移为准**，后到者返回
  `alreadyApplied:true` + 当前状态（幂等，不报错）。
- **撞线**：A、B 同时互拨产生两路独立 `callId`，互不影响；v1 不做呼叫等待/合并。
- **参与方判定**：一切动作由 Host 用 `agents.currentInitiator()`（运行时 Service 目录，研究报告 §3）
  取"我是谁"，比对通话记录的 `caller/callee`——**调用方不得自报身份**，非参与方调用返回 `CALL_DENIED`。

### 2.2 主时序图

```mermaid
sequenceDiagram
  participant A as 会话A（模型+GUI）
  participant H as Host插件（状态机+存储）
  participant B as 会话B（模型+GUI）

  Note over A,H: 阶段一 call → ring
  A->>H: call.dial(to=B, offer)
  H->>H: 生成 callId，记录 caller/callee，state=ringing，启动 RING 定时器
  H->>B: 模型平面：prompt/followup(RING 信令，含 callId/呼叫方/offer/expiresAt)
  H-->>B: UI 平面：推送 call/state(ringing) → 振铃横幅出现（不经模型，即时）

  alt 路径①：接听（B模型调 call.answer(accept) 或 人在GUI点接听）
    B->>H: call.answer(callId, accept)
    H->>A: 模型平面：followup(CONNECTED) ＋ UI 平面：call/state(active)
    H-->>B: call/state(active) → 双方通话芯片出现
    Note over A,B: 阶段二 通话内双向消息
    loop 通话中（每条同构）
      A->>H: call.send(callId, text)
      H->>B: 模型平面：followup(MSG, seq) ＋ UI 平面：call/message
      B->>H: call.send(callId, text)
      H->>A: 模型平面：followup(MSG, seq) ＋ UI 平面：call/message
    end
    alt 路径②a：挂断
      A->>H: call.hangup(callId)
      H->>B: followup(HANGUP) ＋ call/state(ended, hangup-by-caller)
      H->>A: call/state(ended)
    end

  else 路径③：拒接（B模型或人在GUI点拒接）
    B->>H: call.answer(callId, reject, reason?)
    H->>A: followup(REJECTED) ＋ call/state(ended, rejected)
    H-->>B: call/state(ended) → 振铃横幅消失

  else 路径④：超时未接（Host 定时器）
    H->>H: RING_TIMEOUT 到期仍无 accept/reject
    H->>A: followup(MISSED) ＋ call/state(ended, missed)
    H-->>B: call/state(ended) → 振铃横幅消失（B模型下轮读到 RING 时状态已是 ended，answer 得 CALL_INVALID_STATE）

  else 路径⑤：呼叫方反悔（ringing 期取消）
    A->>H: call.hangup(callId)
    H->>B: followup(CANCELLED)（若已送达）＋ call/state(ended, hangup-by-caller)
  end
```

### 2.3 分步描述（实现者按步落地）

**步骤 1 — call（A 发起）**
1. A 模型调 `call.dial({to, offer})`。
2. Host：`currentInitiator()` 取 A；校验 `to`（存在、非自己、非归档）→ 失败抛对应错误码。
3. Host：生成 `callId`（§3.1），写记录 `{callId, caller, callee, offer, state:'ringing', ringExpiresAt, seq:0}`，
   持久化 `storageDomain`。
4. Host → B：模型平面投递 RING（§3.4 格式），用首选封装 `sessionController.prompt()`（退路
   `resolveAgent + followup`），随后 `ctx.sessions.flush(agent.session)` 等落盘确认
   （照抄 `dsh-schedule/src/runtime.ts:360-361`）。
5. Host → B/A 的 Client：推 `call/state(ringing)`（UI 平面即时振铃 + A 侧"呼叫中…"）。
6. Host 启动 RING 定时器（§2.4）。
7. 返回 A：`{callId, state:'ringing', ringExpiresMs}`。**A 的本轮不阻塞等待接听**。

**步骤 2 — ring（被叫感知）**
- UI 平面：B 的 Client 收到 `call/state(ringing)` 即渲染振铃横幅（接听/拒接按钮），**不依赖 B 的模型轮次**。
- 模型平面：B 的 inbox 收到 RING 并被 `wakeDriver` → B 下一轮 prompt 出现 RING 文本 →
  B 模型按消息内指引调 `call.answer`。RING 文本含 `expiresAt`，B 模型据此知道可能已过期（以
  `call.list` 实际状态为准）。

**步骤 3 — accept（接听）**
1. 触发者（B 模型 `call.answer({callId, decision:'accept'})` 或 B 侧人在 GUI 点接听 →
   Client 调同一 Host 方法）。
2. Host 校验 `state==='ringing'`：是→迁移 `active`，记录 `acceptedAt`，取消 RING 定时器；
   否→若已是终态/active，返回 `alreadyApplied:true` + 当前状态。
3. Host → A：模型平面 followup `CONNECTED`（含 `callId`、接通时间）＋ UI 平面 `call/state(active)`。
4. Host → B：UI 平面 `call/state(active)`。
5. A 模型收到 CONNECTED 后可开始 `call.send`。

**步骤 4 — reject（拒接）**
1. 同 3 的触发者二选一，`decision:'reject'`，可带 `reason`。
2. Host 迁移 `ended{outcome:'rejected', reason}`，取消定时器。
3. Host → A：followup `REJECTED`（含 reason）＋ `call/state(ended)`；→ B：`call/state(ended)`
   （振铃横幅消失）。

**步骤 5 — 通话内双向消息**
1. 参与方调 `call.send({callId, text})`；Host 校验 `state==='active'` 且调用方是参与方。
2. Host：`seq += 1`，消息记入通话记录（保留最近 §2.4 的 `MSG_KEEP` 条），持久化。
3. Host → 对端：模型平面 followup `MSG`（§3.4）＋ UI 平面 `call/message{seq, from, text, at}`。
4. **投递语义**：模型平面 = 对端**下一轮**读到（mid-turn 排队，§1.3 边界 2）；UI 平面 = 即时。
   两平面独立，UI 先到不等模型。
5. **catch-up 规则**（写进工具描述）：任何模型轮次开始时，若 `call.list` 显示本会话存在
   `ringing/active` 通话或未读消息，**优先处理通话**（先 `answer`/先回复），再做原任务。

**步骤 6 — hangup（挂断）**
1. 任一参与方（模型或人）调 `call.hangup({callId, reason?})`。
2. Host 校验参与方身份；`active`→`ended{outcome:'hangup-by-caller|hangup-by-callee'}`（按调用方
   是 caller/callee 判）；`ringing` 时调用方调 = 取消（`hangup-by-caller`），被叫调 = 视为
   reject（`outcome:'rejected'`，reason 默认 `callee-hangup`）；已 `ended`→`alreadyApplied:true`。
3. Host → 另一方：模型平面 followup `HANGUP`（含 outcome/reason）＋ UI 平面 `call/state(ended)`；
   → 自己的 Client 也推 `call/state(ended)`。

**步骤 7 — timeout（超时未接）**
1. RING 定时器到期且 `state==='ringing'` → Host 迁移 `ended{outcome:'missed'}`。
2. Host → A：followup `MISSED`＋`call/state(ended, missed)`；→ B：`call/state(ended)`
   （振铃消失）。
3. B 模型**之后**才读到 RING 文本时，`call.answer` 返回 `CALL_INVALID_STATE` + 当前
   `ended{outcome:'missed'}`——消息文本已写明"以 call.list 为准"，不会误接。

**步骤 8 — 对端丢失（补充路径）**
- Host 监听 `agent/disposed`（运行时 Event 目录，研究报告 §1）：对端 Agent 销毁 → 迁移
  `ended{outcome:'peer-lost'}`，通知本方。
- **触发条件含 `ringing`（实现补充，比 v1 规格更严）**：被叫 Agent 在振铃期销毁时，已经没有任何人能接听
  这通电话；若只处理 `active`，呼叫方会保留一条永远无法推进的 pending 记录和一个活着的 RING 定时器
  —— 正是"无残留副作用"验收要禁止的状态。因此 `ringing + 对端销毁` 同样迁移 `ended{outcome:'peer-lost'}`，
  清掉定时器并通知呼叫方。

### 2.4 超时与配置参数

| 参数 | 配置键 | 默认 | 说明 |
|---|---|---|---|
| `RING_TIMEOUT_MS` | `session-call.ringTimeoutMs` | `120000`（2 分钟） | 从 RING 入队起算；下限 10000、上限 600000。给足"对方整轮生成"的时间（§1.3 边界 2/6） |
| `MSG_MAX_CHARS` | —（常量） | `4000` | 单条通话消息上限，超出抛 `CALL_SEND_TOO_LARGE` |
| `MSG_KEEP` | —（常量） | `200` | 每通电话保留的最近消息条数（超出从头淘汰） |
| `RETENTION_DAYS` | `session-call.retentionDays` | `7` | 终态通话记录保留天数（或最多保留 50 条，先到先删） |
| `NOTIFY_MODE` | `session-call.notifyMode` | `"quiet"` | 模型平面唤醒策略：`quiet` = RING 唤醒、MSG 按 1.5s 滑动窗口合并为一次唤醒（上限 6s，通话结束时缓冲作废）、状态通知（`CONNECTED`/`HANGUP`）**不唤醒**；`wake-all` = 每个信号各唤醒一次（早期行为，事件风暴）；`off` = 模型平面完全不唤醒，只靠记录 + UI 平面（补偿见 §1.3 边界 2） |
| `WAKE_POLICY` | `session-call.wakePolicy` | `"always"` | **接收方**的打扰许可（紧急度属发送方、许可属接收方）：`always` = 允许发送方 `steer` 打断当前轮（落 `next-step`，对方下一个 step 看到）；`queue` = 一律降级为 `followup`（落 `next-turn`，等整轮结束）。RING 默认请求插话但同样受此约束；`call_status` 会把该值报给拨号方，`call_send` 被降级时返回 `steer:false`。部署级（一个 Host 一个策略），逐会话免打扰不隐含实现 |
| `RING_RESEND_MAX` | —（常量） | `2` | 崩溃恢复时 RING 重发上限（§1.3 边界 5） |
| `RING_EXTEND_MAX` | —（常量） | `4` | 被叫会话仍在跑自己那一轮时，RING 窗口自动续期次数；续满仍忙才判 `missed`（避免"对方还没看到 RING 就被判超时"） |

---

## 3. 寻址与标识

### 3.1 `callId` 的产生

- 格式：`call-${crypto.randomUUID()}`——对齐 DSH 自身 SessionId 形态
  `session-${randomUUID()}`（`dsh-schedule/src/runtime.ts:441`；研究报告 §3）。
- 产生时机：`call.dial` 内、寻址校验通过之后、发信令之前（Host 单点生成，客户端不可自造）。
- 传递：① RING/MSG 信令文本内携带；② 通话记录的 `caller/callee` 字段；③ Host→Client 事件载荷；
  ④ 所有 tool 的入参/出参。**通话内一切动作只认 `callId`，不再传对端 sessionId**（Host 从记录解析双方）。

### 3.2 对端寻址（"如何知道要跟谁通话"）

1. A 先调 `call.sessions()` 枚举可见会话：内部封装 `sessionController.list()`
   （`dsh-api-session-controller/src/index.ts:275-285`——**列出但不 resume Agent，冷会话也能列出**，
   按 activity 排序，带 `remoteAccess.allows()` 过滤；研究报告 §3）。返回
   `[{sessionId, title, running}]`，默认**排除自己**（防自呼）。
2. A 以 `sessionId` 作为 `call.dial({to})` 的地址。未知 id → `CALL_TARGET_UNKNOWN`；
   自己 → `CALL_TARGET_SELF`。
3. `running` 字段仅是提示（来自 `api-session/status` 观察面），**不影响可呼叫性**——冷会话照呼
   （`resolveAgent` 自动 resume，`dsh-api-session-controller/src/agent.ts:146-169`）。

### 3.3 自身份（"对方如何标识本会话"）

- **模型侧**：Host 在每次 tool 执行时用 `agents.currentInitiator()`（运行时 Service 目录；
  研究报告 §3）取调用方 SessionId——工具**没有** `from` 参数，身份不可伪造。
- **被叫方知道"谁在呼我"**：RING 文本携带 `from=<sessionId>|<title>`（§3.4）；被叫回复时只需
  `callId`，Host 自己解析参与方。
- **被叫方知道"我是谁"**：不需要——`call.answer/send` 由 `currentInitiator()` 判定参与方；
  被叫 GUI 由 Client 会话上下文显示"本会话"。
- **GUI 侧**：Client 端本就持有当前会话 id（会话视图上下文），振铃横幅直接用 Host 推来的
  `callId + peer.title` 渲染。

### 3.4 信令消息封装格式（模型平面）

信令是**普通 user 消息**（`createUserMessage`，同 `schedule` 的 `runtime.ts:353` 做法），机器可读
前缀 + 人可读正文。**接收方以 `call.list` 实际状态为准，不解析文本做状态判断**（文本只是唤醒载体
与摘要）：

```
[session-call] RING callId=call-<uuid> from=<sessionId>|<title> expiresAt=<iso>
你正在被呼叫。发起方留言：<offer 文本>
处理方式：调用 call_answer({callId, decision:"accept"|"reject"}) 接听或拒接；
或在 GUI 振铃横幅点击。当前状态以 call_list({callId}) 为准（可能已被他人接听或超时）。
```

> **命名规则**：信令文本里出现的 tool 名必须是**实际注册名**（`call_answer`、`call_list`、…），
> 不是 §4.1 表格里的语义名 `call.answer` / `call.list`。模型只能调用已注册的工具，
> 写成语义名等于让它去调一个不存在的工具。`protocol.js#formatRing` 与测试断言按注册名同步。

其余三种同构：

```
[session-call] CONNECTED callId=call-<uuid> at=<iso>            # 已接通（给呼叫方）
[session-call] MSG callId=call-<uuid> seq=<n> from=caller|callee: <text>   # 通话内消息
[session-call] HANGUP callId=call-<uuid> outcome=<...> reason=<...>        # 挂断/拒接/未接/对端丢失
```

- 载体选择：首选 `sessionController.prompt()`（幂等 requestId + GUI 同路，`commands.ts:321-377`），
  退路 `resolveAgent + followup`（`commands.ts:322,374` 同款组合）。
- `steer`/`inject` 不承载上述任何信令（§1.2、§1.4）。

---

## 4. 插件对外形态

### 4.1 Host 服务与 tool 清单

插件在 Cordis 宿主上下文注册一个 Host 服务（通话状态机 + `storageDomain:'session_call'`），
并向**所有会话**暴露下列 tool（前缀 `call.` 为语义名；实际注册名遵循实现期 DSH tool 命名惯例，
如 `call_dial`，语义按下表不变）。**所有 tool 的身份一律来自 `currentInitiator()`，无 `from` 参数。**

| tool | 输入 | 输出 | 错误码 | 幂等性 | 可调用方 |
|---|---|---|---|---|---|
| `call.sessions` | 无 | `{sessions:[{sessionId,title,running}]}`（默认排除自己） | — | 只读 | 任何会话 |
| `call.dial` | `{to:sessionId, offer?:string(≤4000)}` | `{callId, state:'ringing', ringExpiresMs, peer:{sessionId,title}}` | `CALL_TARGET_UNKNOWN` / `CALL_TARGET_SELF` / `CALL_TARGET_ARCHIVED` | 每次新 `callId`（重复 dial = 两路呼叫，不合并） | 任何会话（作为 A） |
| `call.answer` | `{callId, decision:'accept'\|'reject', reason?:string}` | `{callId, state, alreadyApplied?:true}` | `CALL_NOT_FOUND` / `CALL_INVALID_STATE` / `CALL_DENIED` | **是**：首次迁移生效，重复调返回当前状态 + `alreadyApplied` | 仅被叫方（B 模型或 B 侧 GUI） |
| `call.send` | `{callId, text:string(≤MSG_MAX_CHARS)}` | `{messageId:'<callId>:<seq>', seq, at, delivery:'model+ui'}` | `CALL_NOT_FOUND` / `CALL_INVALID_STATE`（非 active）/ `CALL_DENIED` / `CALL_SEND_TOO_LARGE` | `seq` 单调递增用于 UI 排序与未读游标；v1 不做发送去重 | 仅参与方，`active` 时 |
| `call.list` | `{callId?}` | 无 `callId`：本会话全部通话摘要 `[{callId,peer,state,outcome,unread,ringExpiresAt}]`；有 `callId`：完整记录 `{..., messages:[{seq,from,text,at}]}`（模型平面调用默认 `markRead:true` 推进未读游标） | `CALL_NOT_FOUND` | 只读（可推进未读游标） | 任何会话（内容按参与方过滤） |
| `call.hangup` | `{callId, reason?:string}` | `{callId, state:'ended', outcome, alreadyApplied?:true}` | `CALL_NOT_FOUND` / `CALL_DENIED` | **是**（终态重复调返回现状） | 仅参与方；`ringing` 期被叫调 = 视为 reject |

- **不提供** `call.poll` 独立 tool：拉取面由 `call.list` 承担；信令主路径是推送（§1.1），
  `call.list` 只作补课/查证（catch-up 规则见 §2.3 步骤 5）。
- **行配置必须是 Standard Schema**：`Config` 用 `@deepseek-ai/schemastery` 的 `z.object(...)` 导出
  （与 `dsh-tool-goal` 同款）。Cordis 走 `Config["~standard"].validate(rowConfig)` 校验行配置，
  裸 JSON Schema 没有 `~standard`，条目会以
  `Cannot read properties of undefined (reading 'validate')` 拒绝激活——工具都注册了、服务却查不到。
- **服务注册**：用 `ctx.provide('sessionCall', service)`（同一 fiber 内声明+赋值），并保存它返回的
  disposer 在卸载时回收；`provide(name)` 只声明、再在别处 `ctx.set` 会让 `ctx.get('sessionCall')`
  一直读到 `undefined`。
- **UI 平面投递数要冒泡**：`service.emit()` 返回真正接受该事件的订阅者数 → `index.js` 的 `push` 原样返回
  → `hub` 的 `#pushOne` 以 `0/false` 判"没人接收"。于是 `dial` 里的 `ui.callee` 反映**真实到达**，
  而不是"调用过 push 就算送达"。两个平面都到不了时 `dial` 才能诚实地拒绝（`CALL_DELIVERY_FAILED`），
  而不是建一个没人能感知的呼叫。
- **Host→Client 通道（实现期定稿，替代原"推送"设想）**：浏览器拿不到 Host 的 `ctx.get('sessionCall')`，
  客户端经 **Typert face** 代理调用：
  - Host 侧声明 `lib/typert.host.js`（`package.json` 的 `./typert` 导出），把 `sessionCall` 的
    `state` / `answer` / `send` / `hangup` 按**位置参数**暴露（参数表同时是 JS 实参个数与线上字段集）；
  - Client 侧 `ctx.remote.$mount(TYPERT_REMOTE)` 后 `ctx.get('remote.sessionCall')` 调用；
  - **振铃不依赖服务端推送**：Client 以**有界轮询**读 `sessionCall.state(sessionId)`——有 pending 时
    800ms、空闲 5s 心跳、slot 首次渲染立即触发一次。这本就是 §1.3 边界 2 的人侧补偿，不新增推送通道。
  - 同进程内仍保留 `service.emit()` 事件面（`call/state` / `call/message`），供不需要 gateway 的宿主或测试；
    它**不是**跨进程通道。

### 4.2 客户端 UI 触发点

| UI | 触发点 | 显示 | 操作 | 依据 |
|---|---|---|---|---|
| **振铃横幅**（被叫） | 收到 `call/state(ringing)` | 来电：呼叫方 title、offer 摘要、倒计时（`ringExpiresAt`） | 接听 → 调 Host `call.answer(accept)`；拒接 → `call.answer(reject)` | slot 候选 `shell.overlay` 或会话头部插槽（`ui-plugin.md:5,11`；研究报告 §5.2） |
| **通话芯片**（双方） | 轮询发现 `active` / `ringing`（呼叫方"呼叫中…"） | 进行中通话、未读数、对端名、**消息列表**（取 `state()` 行的 `messages`） | **输入框 + 发送**（`sessionCall.send`）、点开清未读、挂断（`sessionCall.hangup`） | slot 候选 `conversation.composer.dock`（`ui-plugin.md:5`） |
| **呼叫中/结果提示**（呼叫方） | `call/state` 各迁移 | calling… 转圈 / connected / rejected+reason / missed | 取消（`ringing` 期 `call.hangup`） | 同芯片或 toast |
| **列表角标**（可选，v2） | 同上 | 会话列表未读点 | — | **DSH 无原生未读**（研究报告 §2.6，`SidebarRoot.tsx:302`）；v1 明确不做，避免依赖不存在的原语 |

- **本会话身份只来自 slot 注入**：注册时 `inject: (sessionId) => ({ sessionId })`，组件以 prop 取得；
  Client 半 `inject` 声明 `slots/sessions/locale/remote`，**不在注入前裸读 `ctx.sessions`**，也没有全局兜底。
- 全部 UI 由**本插件 Client 半注册 slot** 提供；具体可用槽位与 props **实现时用
  `cordis_inspect_query` 的 `Slots.listSubTree` 现查**（t1 §6-3），上表 slot 名为候选非承诺。
- 振铃/消息渲染只依赖 Host 推送事件，**不依赖对端模型轮次**（§1.1 人侧平面）。

---

## 5. 与既有插件及配置的隔离

实现必须满足（验收逐条核对，见 §7-A8）：

1. **不动 `dsh-message-edit`**：不修改其任何文件、不复用/覆盖其 service、不改其 profile 条目。
2. **不动 `dsh-prompt-edit-src`**：同上。
3. **不动 profile 配置**：协议实现不依赖修改任何既有 profile 配置条目；若插件启用流程强制要求
   注册，**只允许新增独立条目、禁止改动既有键**，且改动前向 captain 报告、验收时以 diff 证明
   `dsh-message-edit`/`dsh-prompt-edit-src` 相关条目零变化。
4. **不写任何一方的 session log**：零 `Session.append` 自定义事件（`practices.md:21`）；
   信令/通话状态只存进程内存 + `storageDomain`。
5. **存储命名空间隔离**：只用 `storageDomain:'session_call'`，不读写其他插件的键。
   （域名必须是合法标识符：`storageDomain.open({name})` 拒绝 `session-call` 这类带 `-` 的名字，
   所以域名为 `session_call`；连字符形式只保留在事件名前缀与人类可读文案里。open 失败时不得静默
   降级，必须 warn 出"记录只存内存、崩溃恢复失效"，否则重启丢通话会看起来一切正常。）
6. **不改运行时**：不 monkey-patch `sessionController`/`Agent` 原型，不修改
   `node_modules/@deepseek-ai/*`；只消费公开 Service、事件与 `followup/prompt`。
7. **不以受限原语为地基**：不用 `subagents.sendMessage`（同树限制，`manager.ts:567-574`）、
   不用事件总线投递；`schedule` 仅作**可选的预约呼叫兜底**（v1 可不实现），且需显式配置，
   注意 `MIN_DELIVERY_INTERVAL_MS`（`runtime.ts:30-31`）与归档拒绝（`runtime.ts:429-431`）。
8. **文件范围**：实现只在 `dsh-session-call/` 目录下新增文件。

---

## 6. 未验证项与实现期检查点（诚实边界）

1. **`prompt()` 进程内 `@Remote` 语义**（t1 §6-1）：`dsh-api-session-controller/src/index.ts:483-490`
   会为非 owner 记录 principal；进程内直调与 Remote 调用在幂等键、principal 上是否完全同语义需实测。
   **退路（默认采纳直至实测通过）**：直调 `resolveAgent + followup`（`commands.ts:322,374` 同款，
   已被 `schedule/runtime.ts:352-367` 生产采用）。
2. **源码副本 vs `app.asar` 一致性**：版本号 `0.2.2-rc.5`、构建提交一致但未做逐字节哈希比对
   （t1 §6-2）。若实现行为与规格不符，先复核运行时副本再改协议。
3. **Client slot 与 transport**：`shell.overlay`/`conversation.composer.dock` 为候选（`ui-plugin.md:5,11`），
   实现前用 `cordis_inspect_query`（host `Slots` provider）`Slots.listSubTree` 现查确认（t1 §6-3）。
4. **归档会话在 `prompt/resolveAgent` 下的行为**：`schedule` 侧拒绝有据（`runtime.ts:429-431`），
   `sessionController` 侧未实测 → 实现 `call.dial` 预检并把实测结果回填 §1.3 边界 3。
5. **mid-turn 排队表现**：B running 时连续多条 `call.send` 的 inbox 排列与一轮内合并读取行为，
   需实测确认（影响 catch-up 提示措辞，不影响协议正确性）。
6. **`agent/disposed` 触发时机**：研究报告 §1 记其在 driver 静默后、session detach 前发出——
   `peer-lost` 迁移实现后需验证不会在正常挂断时误触发。

---

## 7. 验收标准（实现者逐条独立核对，✅/❌）

对本规格（t2 requirements）的验收：

- **A1 时序完整**：§2.2 时序图与 §2.3 分步描述同时存在，且覆盖 dial、ring、accept、reject、
  通话内双向消息、hangup、timeout 七条路径 → 打开 `DESIGN.md` 按标题核对，缺一即 ❌。
- **A2 选型有据**：§1.2 表格逐条回应 t1 判定表全部 10 项，每项带 `文件:行号` 引用 →
  `grep -cE ':[0-9]+' DESIGN.md` 且人工核对 10 行齐全；引用可回到证据根目录原文核验（t2 已抽查
  `agent.ts:171-190`、`commands.ts:321,373-374`、`runtime.ts:31` 三处一致）。
- **A3 边界显式**：§1.3 存在且含 6 个边界小节，其中"mid-turn 不能 next-turn 插队""冷会话
  resume""归档可能拒绝""prompt 进程内语义未实测"四条各有**影响 + 补偿**，无一条被隐去 →
  按小节标题逐条核对。
- **A4 禁用读记忆**：§0 与 §1.4 明确声明 `session_search`/共享文件/历史事件回放**不得作为信令**，
  并给出 wakeDriver/GUI 即时渲染判据 → `grep -n 'session_search' DESIGN.md` 至少命中 §1.4 声明。
- **A5 寻址明确**：§3 给出 `callId` 格式与产生时机（§3.1）、对端枚举方式及"不 resume"标注
  （§3.2）、自身份 `currentInitiator`（§3.3）、信令封装格式（§3.4）→ 四小节齐全且含
  `call-${randomUUID()}`、`sessionController.list`、`currentInitiator` 三个关键词。
- **A6 tool 表可执行**：§4.1 每个 tool（`call.sessions/dial/answer/send/list/hangup`）都有
  输入、输出、错误码、幂等性、可调用方五列非空 → 按表逐格核对。
- **A7 UI 触发点明确**：§4.2 列出振铃横幅、通话芯片、呼叫提示的触发事件与操作，标注 slot 为
  "候选、实现时现查"，并列出 Host→Client 事件名（`call/state`、`call/message`）→ 核对存在。
- **A8 隔离声明**：§5 含 8 条，明确点名不动 `dsh-message-edit`、`dsh-prompt-edit-src`、
  profile 配置、session log、他人 storageDomain → 按条核对。
- **A9 迁移触发者**：§2.1 状态表每行的"进入/离开条件"均标注触发者（A 模型/B 模型/人/Host 定时器/
  Host 事件监听）→ 逐行核对无空缺。
- **A10 参数成文**：§2.4 表含 `RING_TIMEOUT_MS` 默认 120000 与配置键 `session-call.ringTimeoutMs`，
  及 `MSG_MAX_CHARS/MSG_KEEP/RETENTION_DAYS/RING_RESEND_MAX` → 核对默认值与键名。
- **A11 实测退路**：§6 含 `prompt()` 进程内语义未验证及默认退路 `resolveAgent + followup` →
  核对存在且退路与 §1.1/§3.4 一致。
- **A12 信令判据可复验**：按 §0 判据审视 §1.1 首选方案——RING/MSG/CONNECTED/HANGUP 均为
  "入 inbox + wakeDriver"或"Host 推 Client"，无一条依赖对方主动读取 → 逐条对照。

对后续实现（t3+）的预置验收锚点（本任务不执行，仅固化判据）：
实现完成时，A1–A12 中引用的结构必须仍然成立；任何对 §1.1 选型的改动须先修订本规格并重新过
requirements 评审。
