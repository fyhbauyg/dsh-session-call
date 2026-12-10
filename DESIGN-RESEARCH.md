# DSH 跨会话信令原语调查（t1）

只读调查结论。目标：为「会话 A 主动向会话 B 发起呼叫（振铃/接听/拒接/通话中互发消息）」选出可用的信令原语。

**证据根目录**（本机安装，DSH 0.2.2-rc.5，与 `app.asar/dsh` 同版本同内容的可读解包副本）：

```
<DSH_INSTALL>\
```

下文 `文件:行号` 均相对于该根目录。运行时目录另有一份 `resources\app.asar\dsh`（asar 内，本会话工具无法直接读取），结论以可读副本 + `cordis_inspect_query` 运行时目录为准。

调查方式：`cordis_inspect_query`（host `Service` / `Event` 目录）+ 包源码 `src/*.ts` + `dsh/docs/*` + `dsh-doc` 技能 references。**已排除**：`session_search` / `session_event_search` 这类读历史会话记忆的原语（那是回忆，不是信令）。

---

## 1. Cordis 插件宿主是否所有会话共享同一上下文？

**结论：可行（共享）。一个 Host 插件实例 = 一个 `apply(ctx)`，在同一进程内服务所有会话。**

| 证据 | 出处 |
|---|---|
| 「plugins contribute services, typed events, and reversible effects to a **shared context**. Every part of the product is a plugin」 | `node_modules/@deepseek-ai/dsh/docs/architecture.md:9` |
| 「A running `dsh` is a plugin tree composed at boot from ordered layers」——插件树按 profile 在启动时组装一次，不按会话组装 | `dsh/docs/architecture.md:15` |
| 每个 Agent 拥有派生的子上下文 `agent.ctx`（scope），宿主插件在 `agent/created` 监听里拿到它做 per-session 注册 | `dsh-agent-preset/skills/dsh-doc/references/practices.md:19`；`dsh/docs/subsystems/core.md:49` |
| `agent/created` 是 `serial` 事件且带 `this: Scoped<Agent>`，宿主级监听器不加 scope 就会收到**所有** Agent 的创建 | 运行时 Event 目录（`cordis_inspect_query` host/Event）：`'agent/created'(this: Scoped<Agent>, payload: { agent, source, signal })` |
| `ctx.agents` 注册表在宿主上下文上，`get(id)` / `list()` 可取任意存活会话的 Agent | `node_modules/@deepseek-ai/dsh-agent/src/index.ts:580-590` |

**含义**：插件自己的状态（通话表、振铃状态）必须以 `SessionId` 为键存在宿主上下文里；per-session 的事件注册挂在 `agent.ctx` 上（并按 `practices.md:19` 双重持有 disposer），卸载插件或 Agent 销毁时自动回收。`agent/disposed` 事件可用于清理（Event 目录：`'agent/disposed'`，AgentLoop 在 driver 静默后、session detach 前发出）。

---

## 2. 向另一个（可能空闲/冷的）会话注入消息并唤醒它的 API

### 2.1 `agent.followup()` / `steer()` / `inject()` —— 核心原语 ✅ 可行

`node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:171-190`

```ts
send(message, target, wakeup)   // :171  入队 + (wakeup ? wakeDriver() : no)
followup(input)  = send(input, 'next-turn', true)   // :180-182  唤醒，开新一轮
steer(input)     = send(input, 'next-step',  true)  // :184-186  唤醒，插到当前步
inject(input)    = send(input, 'next-step',  false) // :188-190  不唤醒
```

- `followup` 会 `wakeDriver()`（`agent.ts:177`），**空闲会话会被真正叫醒并开始一轮模型调用**。
- `inject` **不唤醒**：`practices.md:29`「`agent.inject()` does not wake it, so injected context can wait in the inbox until other input arrives」；`dsh/docs/architecture.md:112` 同义（注入的上下文等待一条唤醒消息）。
- 文档层面对应「Queued + steering messages | core `Agent.followup()` / `Agent.steer()`」：`dsh/docs/cookbook/extension-cookbook.md:110`。

**设计用法**：`inject()` 放"通话上下文/来电说明"（不打断对方），`followup()` 放真正的信令（振铃、接听确认、通话消息），因为只有它会唤醒。

### 2.2 `sessionController.prompt()` —— GUI 同款投递路径 ✅ 可行（推荐封装）

- 服务签名：`sessionController` → `@Remote('prompt') async prompt(request: SessionPromptRequest, signal)`（运行时 Service 目录）。
- 实现链：`dsh-api-session-controller/src/index.ts:468-492` → `commands.prompt()` `src/commands.ts:321` → `resolveAgent(request.sessionId)`（`commands.ts:542-546`）→ `agent.followup(message)`（`commands.ts:373-374`；`mode==='steer'` 时 `agent.steer(message)`，`commands.ts:373`）。
- **冷会话会被恢复**：`src/agent.ts:146-153`「Resolve or resume one ordinary Session, deduplicating concurrent resumes」，`resolveAgent` 内部 `liveAgent()` 取不到就 resume（`src/agent.ts:164-169`）。
- 幂等：按 `requestId` 去重（`commands.ts:348`、`hasPromptRequest` `commands.ts:390-413`），重发同一 requestId 不会产生第二条逻辑消息。
- 持久化确认：`ctx.sessions.flush(agent.session)`（`dsh-schedule/src/runtime.ts:360-361` 用同一套路等待落盘确认）。

**这是「A 叫醒 B」最省事的一条**：不需要自己管 resume，且与 GUI 发消息完全同路（同一幂等与落盘语义）。

### 2.3 `schedule` 跨会话投递 —— 可行但需绕行 ⚠️

- 投递实现与 2.1 同源：`dsh-schedule/src/runtime.ts:352-367` `send()` 就是 `createUserMessage(...)` + `agent.followup(message)` + `sessions.flush()`。
- 目标解析：`runtime.ts:425-451` `resolveTarget()` 支持 `kind:'session'`（已有会话，`runtime.ts:432-434`）、`new_once`、`new`；已有/预留会话通过 waterfall 恢复：`runtime.ts:465-467`
  `this.ctx.waterfall('schedule/resolve-agent', sessionId, () => this.resolveAgent(sessionId))`。
- 该 waterfall 的默认提供方：Web 组合注入 `sessionController` 作为 fallback（`dsh-schedule/README.md:53`；`dsh/docs/subsystems/schedule.md:127`、`:297-308` 签名 `'schedule/resolve-agent'(sessionId, next): Promise<Agent>`）。SDK 嵌入侧另有实现：`dsh-sdk-jsonrpc-server/src/server.ts:144`。
- **限制**：非 `new` 目标有固定投递间隔下限 `MIN_DELIVERY_INTERVAL_MS`（`runtime.ts:30-31`），到期投递被 floor 到该间隔；且必须先落一条 durable task、文本被 reminder framing 包装（`runtime.ts:353`、`renderReminderFraming`）。
- 归档会话直接拒绝：`runtime.ts:429-431` `schedule/target-archived`。

**结论**：适合"定时/预约式呼叫"（例如 X 分钟后呼叫 B、兜底振铃），**不适合实时振铃信令**（有间隔下限 + durable task 开销）。作为兜底通道保留。

### 2.4 `subagents.sendMessage()` —— 仅限同一棵子代理树 ⚠️ 需绕行

- 签名：`subagents.sendMessage(sender: Agent, targetId: SessionId, content, options)`（运行时 Service 目录）。
- 鉴权：`dsh-subagent/src/manager.ts:567-574` —— `sender.id === targetId` 抛 `UNAUTHORIZED`，随后 `rootOf(sender)` 决定树范围，只能投给**同一棵树里的成员**。
- 投递同样是 `agent.followup(message)`：`dsh-subagent/src/manager.ts:656`（成员）、`:686`（父）。
- `targetId` 语义：`dsh-subagent/src/index.ts:362`「another root or continuable member's durable Session id」。
- AgentTeams 邮箱就建在它上面：`dsh-agent-team/src/index.ts:65`「teammates are subagents, so subagent limits and inbox delivery apply」；`dsh-agent-team/src/types.ts:182`「Historical mailbox enqueue; **new sends use the target Agent inbox**」。

**结论**：两个**互相独立的顶层会话**（各自是 root）之间**不能**用它互发；只有父子/同树关系可用。呼叫通道若要打通任意两个会话，不能以它为地基（可作为"通话双方恰好是同一棵树"时的加速路径）。

### 2.5 会话事件总线 —— 只可观测，不可投递 ❌/✅

运行时 Event 目录里与"另一个会话正在发生什么"相关的事件（均为宿主进程内 emit，宿主插件可监听）：

| 事件 | 模式 | 签名要点 |
|---|---|---|
| `session/created` | emit | `(this: Scoped<Session>, session)` |
| `session/event` | emit | post-commit、fire-and-forget 的 append feed |
| `session/disposed` | emit | 会话离开 store |
| `session/flush` | parallel | 落盘检查点（可 await） |
| `agent/inbox/inserted` | emit | 一条消息进入实时 inbox |
| `agent/inbox/claimed` / `discarded` | emit | 消息被领取/丢弃 |
| `agent/status` | emit | `idle ⇄ running` |
| `api-session/added` / `removed` | emit | 会话进入/离开宿主注册表 |
| `api-session/status` | emit | `(sessionId, running)` —— 已转发给客户端（`dsh-api-remotes/src/remote-events.ts`，客户端消费于 `dsh-client-ui-session/src/client/index.ts`） |
| `api-session/activity` | emit | `(sessionId, updatedAt)` —— 只推进会话列表排序 |

**结论**：事件总线是**观察面**（A 可以监听 B 的 `agent/status`、`agent/inbox/inserted` 来知道 B 是否空闲、是否收到消息），不是投递面；**不能**用它把消息塞给 B。

### 2.6 GUI 未读/角标机制 ❌ 不存在（需绕行）

- `dsh-api-session-controller/src` 全目录 `unread|Unread` **0 匹配**；`dsh-client-ui-session/src` **0 匹配**。
- 客户端拿到的只有"运行中"状态（`api-session/status`，见上表）与按 activity 排序的列表（`sessionController.list` 注释「visible Session summaries **ordered by activity**」，`dsh-api-session-controller/src/index.ts:275-285`）。
- 侧栏 `dsh-client-ui-sidebar` 中的 badge 只有 brand/version 与 `sidebar.toggle.badge` 插槽（`src/client/SidebarRoot.tsx:48-54`、`:302`），与会话未读无关。

**结论**：DSH 没有原生"未读小圆点/角标"可复用。振铃 UI 必须由本插件自己提供（Client 半 + slot），见 §4。

### 2.7 向目标会话日志追加自定义"来电事件" ❌ 不可行

`dsh-agent-preset/skills/dsh-doc/references/practices.md:21`：

> Do not append session events with a new `type`. Readers accept an unknown stored event only when its envelope carries `ignorable: true`, and live `Session.append()` cannot set that marker, so the Session would refuse to reopen. `appendPluginRecord()` writes ignorable `plugin:` records, but it is reserved for DSH's experimental packages…

**结论**：不能靠"往 B 的日志里写一条 `call/incoming` 事件"来信令——会让 B 的会话日后打不开。信令状态必须放在插件自己的存储（`storageDomain` / 进程内存）里。

---

## 3. 插件工具如何枚举并寻址"其他会话"（session id 从哪来）

| 来源 | 能力 | 出处 |
|---|---|---|
| `ctx.agents.list()` / `ctx.agents.get(id)` | 列出/取**当前存活**的 Agent（冷会话取不到，返回 `undefined`） | `dsh-agent/src/index.ts:580-590` |
| `ctx.sessions.list()` / `get(id)` | 进程内存中的 Session store | 运行时 Service 目录 `sessions`（「In-memory session store (`ctx.sessions`)」） |
| `sessionController.list(request, signal)` `@Remote('list')` | **枚举可见会话行，且不 resume Agent**（冷会话也能列出），按 activity 排序；带 `remoteAccess.allows()` 过滤 | `dsh-api-session-controller/src/index.ts:275-285` |
| `sessionController.resolveAgent(sessionId)` | **把 sessionId 解析成活 Agent（冷会话自动 resume，去重并发 resume）** | `dsh-api-session-controller/src/index.ts:266-273` → `src/agent.ts:146-169` |
| `ctx.subagents.listDescendants(rootSessionId)` | 只用于子代理树内枚举 | 运行时 Service 目录 `subagents` |
| `ctx.agents.currentInitiator()` / `requireInitiator()` | 工具执行时拿**调用方** Agent（判断"我是谁"） | 运行时 Service 目录 `agents` |
| SessionId 形态 | `session-${randomUUID()}` | `dsh-schedule/src/runtime.ts:441` |

**推荐寻址链**（A 呼叫 B）：

```
sessionController.list()            // 枚举，拿到 SessionId（含冷会话）
  → sessionController.resolveAgent(B)   // 冷会话自动 resume，得到活 Agent
  → agent.followup(createUserMessage({...}))   // 真正唤醒 B（振铃/通话消息）
  → ctx.sessions.flush(agent.session)          // 等落盘确认（照抄 schedule/runtime.ts:360）
```

只观察不唤醒时用 `ctx.agents.get(B)`（未存活则说明 B 处于冷态）+ 监听 `agent/status`、`api-session/status`。

---

## 4. 汇总判定表

| # | 原语 | 判定 | 关键证据 |
|---|---|---|---|
| 1 | 单个 Cordis 插件实例服务所有会话 | **可行** | `dsh/docs/architecture.md:9,15`；`practices.md:19` |
| 2 | `agent.followup()` 唤醒另一会话 | **可行（核心）** | `dsh-agent-loop/src/agent.ts:171-190` |
| 3 | `agent.inject()` 静默注入（不唤醒） | **可行（仅上下文，非信令）** | `agent.ts:188-190`；`practices.md:29` |
| 4 | `sessionController.prompt()` 投递+唤醒+冷会话 resume | **可行（推荐）** | `api-session-controller/src/index.ts:468`、`commands.ts:321,373-374,542`、`agent.ts:146-169` |
| 5 | `schedule` 跨会话投递 | **需绕行**（间隔下限 + durable task，适合预约呼叫，不适合实时振铃） | `dsh-schedule/src/runtime.ts:30-31,352-367,425-467`；`dsh-schedule/README.md:53` |
| 6 | `subagents.sendMessage()` | **需绕行**（仅同一子代理树；两个顶层会话互发不可用） | `dsh-subagent/src/manager.ts:567-574,656`；`dsh-agent-team/src/index.ts:65` |
| 7 | `session/event`、`agent/*`、`api-session/*` 事件总线 | **观察可行 / 投递不可行** | 运行时 Event 目录 |
| 8 | GUI 未读/角标 | **不可行（不存在）** → 用插件自己的 Client slot | `api-session-controller/src`、`client-ui-session/src` 均 0 匹配；`SidebarRoot.tsx:302` |
| 9 | 往目标会话日志写自定义事件 | **不可行**（会破坏会话可重开性） | `practices.md:21` |
| 10 | `session_search` 类读历史记忆 | **排除**（不是信令） | 任务约定 |

---

## 5. 对协议设计的直接推论（供 t2 定协议参考）

1. **信令载体**：Host 侧进程内服务（通话表 + 状态机，键 = `SessionId`），持久化用 `storageDomain`（schedule 依赖它，`dsh-schedule/README.md:53`）。不要写进任何一方的 session log。
2. **被叫方如何"知道自己被呼叫"**（用户核心命题）：
   - 模型侧：`sessionController.resolveAgent(B)` → `B.followup(来电信令消息)`，B 的 inbox 收到消息并被真正唤醒 → B 的下一轮 prompt 里自然出现"你在被呼叫"。这是唯一能**主动叫醒空闲会话**的路径（`followup` 的 `wakeup=true`，`agent.ts:177`）。
   - 人侧（GUI 振铃）：插件自己的 Client 半注册 slot（`ctx.slots.inject` / `ctx.slots.register`，`dsh-doc/references/ui-plugin.md:11`；可用 `shell.overlay` 或 `conversation.composer.dock`，`ui-plugin.md:5`），由 Host 服务状态驱动；Host↔Client 用 bundle 的 `dsh.client` 双半结构。
   - 静默上下文（不打断对方当前轮）：`inject()`，等 B 自然被唤醒时读到。
3. **呼叫方如何知道对方状态**：监听 `agent/status` / `api-session/status`（B 是否 running）、`agent/inbox/inserted`（消息是否入队）、`ctx.sessions.flush()` 返回值（是否落盘）。
4. **兜底/预约呼叫**：`schedule`（`target: session`）可作为"稍后呼叫"通道，注意 `MIN_DELIVERY_INTERVAL_MS` 与归档会话拒绝。
5. **不要依赖** `subagents.sendMessage` 打通任意两会话；它只在同树内成立。

## 6. 未验证项（诚实边界）

- `sessionController.prompt()` 的 `@Remote` 方法**进程内直接调用**是否与 Remote 调用完全同语义（幂等键、principal 记录差异：`index.ts:483-490` 会记录非 owner 的 principal），实现时需实测；退路是直接用 §3 的 `resolveAgent + agent.followup` 组合（该组合已被 schedule 与 commands 两处生产代码采用）。
- 本机源码副本与 `app.asar` 内副本是否逐字节一致未做哈希比对（版本号 `0.2.2-rc.5`、构建提交 `3f85d888…` 一致，见 `resources/app/package.json`）。
- Client slot 的具体可用槽位与 props 需在实现阶段用 `cordis_inspect_query` `Slots.listSubTree` 现查。
