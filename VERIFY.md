# VERIFY.md — t4 运行验证报告：验收逐条核对 + 双会话真实冒烟

> 执行者：verifier（t4）
> 对象：`dsh-session-call/`（t3 产物）与 `dsh-session-call/DESIGN.md`（t2 产物）
> 判定：**needs_revision**（核心信令在设计上成立、在真实 Host 里也确已跑通，但**当前交付的插件在真实 Host 中无法挂载**，且 Host 服务发布、storageDomain 命名、信令文本里的工具名各有实质缺陷，见 §7）
> 环境：Windows / Node v24.11.0 / DSH 0.2.2-rc.5（`C:\Users\congge\AppData\Local\Programs\DeepSeek Harness\resources\app\dsh`，构建提交 `3f85d888`）
> 隔离：全部运行验证在 `C:\Users\congge\Documents\dsh\.verify\` 下进行，`DSH_HOME` 指向 `.verify/home`，**未安装到任何用户 profile、未改动用户 profile/工作区/会话**。

---

## 0. 一页结论

| 项 | 结果 |
|---|---|
| t3 给出的 4 条 verify 命令 | **全部真实执行、全部 exit 0**（`node --check` ×6、smoke 133 检查、call-lifecycle 130 检查） |
| DESIGN.md A1–A12（对规格） | **12/12 通过**（结构、依据、边界、判据逐条可核对，证据在 §2） |
| A1–A12 要求"实现时结构仍然成立" | **通过**（6 个 tool 名/参数/错误码、状态机、常量、身份规则与规格一致） |
| 真实双会话冒烟（A 呼叫→B 感知→接听→互发→挂断） | **在真实 Host + 两个真实 Session/Agent 上执行，16/16 检查通过**（§4） |
| 信令是否真的可达（不是读文件） | **已证明**：B 从 `idle` 被唤醒，其自身 Session 日志出现 `agent/inbox/spliced`(RING) → `turn/start` → 本批消息被 claim（§5） |
| 交付的插件能否被真实 Host 装载 | **不能**：`Config` 不是 Standard Schema，插件行根本不激活（F1）；即使修掉，`sessionCall` 服务也发布不出来（F2） |
| 判定 | **needs_revision** — F1、F2 为阻塞项；F5 需规格改名；F3、F4 应一并修 |

一句话：**协议选型是对的，真实运行时已经证明"能叫醒对方"，但这份代码今天装不上 Host，振铃 UI 也起不来。**

---

## 1. 方法

t3 的单测（`test/*.mjs`）用**假的 ctx 与假的 deliver 端口**驱动 Hub，所以它们只能证明状态机本身正确，*不能*证明插件在真实 Host 中能被装载、信令能被真实 `followup` 投递。因此本次验证增加了一层真实运行时证据：

1. 用 DSH 自己的 profile 启动器（`@deepseek-ai/dsh/lib/profile-boot.js` 的 `runProfile`）在**本进程内**拉起 `dsh-base + dsh-web-app`（HTTP 传输用 `--port 0` 随机端口，`hmr` 关闭），并插入被测插件；
2. 用真实 `ctx.agents.create()` 建两个真实 Session/Agent（A、B）；
3. 直接调插件发布的 Host 服务，跑完整通话；同时读 **B 自己的 Session 事件日志**判断"B 是否感知到被呼叫"（这是运行时 inbox，不是共享文件、不是历史搜索）。

脚本与原始日志（均在工作区、不属于交付物，可复现）：

| 文件 | 作用 |
|---|---|
| `.verify/boot-probe.mjs` | 最小探针：Host 起了哪些服务、插件是否发布 `sessionCall` |
| `.verify/run-profile.mjs` | 参数化启动 `probe` / `probe-pristine` / `probe-cfgonly` 三个 profile |
| `.verify/dual-session-smoke.mjs` | **双会话冒烟**（16 项检查） |
| `.verify/wake-diagnostic.mjs` | 唤醒证据：B 的 Session 事件序列与 Agent 状态 |
| `.verify/storage-diagnostic.mjs` | storageDomain 域名合法性诊断 |
| `.verify/pristine/` | 被测代码的**原样**副本（无任何改动） |
| `.verify/cfgonly/` | 仅去掉 `Config` 导出的副本（用于把 F1 与 F2 分离） |
| `.verify/plugin/` | 修掉 F1+F2 后的副本（用于证明"其余部分可用"） |
| `.verify/*.log` | 下列所有引用的原始输出 |

三个 profile 的补丁相同，只是指向不同的插件副本：

```yaml
# .verify/home/profiles/probe/cordis.patch.yml
- id: hmr
  disabled: true
- insert:
    - id: session-call-probe
      name: 'file:///C:/Users/congge/Documents/dsh/.verify/plugin/index.js'
      inject: [tools, agents, sessions, sessionController, storageDomain]
```

---

## 2. A1–A12 逐条核对（对规格）

对规格的验收本身（t2 requirements）逐条跑过，全部通过：

| 项 | 判据 | 实测证据 | 判定 |
|---|---|---|---|
| A1 时序完整 | §2.2 时序图 + §2.3 分步，覆盖 dial/ring/accept/reject/双向消息/hangup/timeout | `grep -n '^### ' DESIGN.md`：`155:### 2.2 主时序图`、`202:### 2.3 分步描述`；步骤 1–7 依次覆盖七条路径，步骤 8 补 peer-lost | ✅ |
| A2 选型有据 | §1.2 表 10 行且带 `文件:行号` | `grep -cE ':[0-9]+' DESIGN.md` = **48**；§1.2 表 10 行（第 66–75 行）逐条回应 t1 判定表，含 `agent.ts:171-190`、`commands.ts:321-377`、`runtime.ts:30-31,429-431`、`manager.ts:567-574`、`practices.md:21` | ✅ |
| A3 边界显式 | §1.3 六个边界，四条含影响+补偿 | `grep -n '^\*\*边界' DESIGN.md` = 79/84/96/102/109/115，边界 2（mid-turn 延迟）含三层补偿，边界 3（归档）、4（prompt 未实测）、5（崩溃恢复）均有补偿，边界 6（唤醒≠立刻处理） | ✅ |
| A4 禁用读记忆 | §0/§1.4 声明 `session_search`/共享文件/历史回放不得作信令 | `grep -n 'session_search' DESIGN.md` → 25（§0 判据）、123（§1.4 第 1 条）、75（§1.2 第 10 项） | ✅ |
| A5 寻址明确 | §3.1–§3.4 + 三个关键词 | 文档含 `call-${randomUUID()}`（§3.1）、`sessionController.list`（§3.2 第 289 行）、`currentInitiator`（§3.3）；四小节齐全 | ✅ |
| A6 tool 表可执行 | §4.1 每 tool 五列非空 | 第 344–351 行：`call.sessions/dial/answer/send/list/hangup` 六行，输入/输出/错误码/幂等/可调用方均非空 | ✅ |
| A7 UI 触发点明确 | §4.2 三类 UI + slot 标注"候选"+Host→Client 事件名 | 第 360–371 行：振铃横幅/通话芯片/呼叫中提示，slot 明确写"候选非承诺"，事件名 `call/state`、`call/message`（第 356–357 行） | ✅ |
| A8 隔离声明 | §5 八条，点名两个既有插件/profile/log/storageDomain | 第 379–392 行 8 条，逐条点名 `dsh-message-edit`、`dsh-prompt-edit-src`、profile 配置、session log、storageDomain | ✅ |
| A9 迁移触发者 | §2.1 每行标注触发者 | 第 141–146 行五列表，进入/离开条件全部带"（A 模型/B 模型/人/Host 定时器/Host 事件监听）" | ✅ |
| A10 参数成文 | §2.4 含 `RING_TIMEOUT_MS=120000`、`session-call.ringTimeoutMs` 等 5 个 | 第 269–273 行齐全；实现 `lib/protocol.js:12,18,20,22,26` 数值一致（120000/4000/200/7/2） | ✅ |
| A11 实测退路 | §6 含 prompt() 未验证 + 默认退路 `resolveAgent + followup` | 第 396–401 行第 1 条；实现 `index.js:147-172 createDeliver` 正是 resolveAgent→followup→flush | ✅ |
| A12 信令判据可复验 | §1.1 四种信令均为"入 inbox + wakeDriver"或"Host 推 Client" | §1.1 第 38–60 行；实现 `lib/protocol.js:99-136` 生成 RING/CONNECTED/MSG/HANGUP 文本，全部经 `createDeliver` 入对方 inbox | ✅ |

"实现完成时 A1–A12 引用结构仍成立"的对照（静态）：

- 6 个 tool 名与 §4.1 语义一一对应：`call_sessions/call_dial/call_answer/call_send/call_list/call_hangup`（`lib/tools.js:66,96,132,164,195,216`）；参数与错误码与表内一致。
- 状态机 `ringing → active → ended` 与 outcome 集合（`rejected/missed/hangup-by-caller/hangup-by-callee/peer-lost`）与 §2.1 一致（`lib/hub.js:304-320,530-565,673-698`）。
- 身份一律来自 `ctx.agents.currentInitiator()`，tool 无 `from` 参数（`index.js:301`、`lib/tools.js:56-62`）。
- 隔离：本次被改文件全部位于 `dsh-session-call/`；工作区根目录 3 小时内无其他文件被修改（`find . -maxdepth 2 -newermt '-3 hours' -not -path './dsh-session-call*' …` 输出为空；本验证额外只写了 `.verify/`）。

---

## 3. verify 命令真实执行（原样输出）

```
$ cd C:/Users/congge/Documents/dsh
$ for f in index.js client.js lib/hub.js lib/protocol.js lib/service.js lib/tools.js; do node --check "dsh-session-call/$f" && echo "ok $f"; done
ok index.js
ok client.js
ok lib/hub.js
ok lib/protocol.js
ok lib/service.js
ok lib/tools.js
exit 0

$ node dsh-session-call/test/smoke.mjs
...
smoke: 133 checks passed
exit 0

$ node dsh-session-call/test/call-lifecycle.mjs
...
call-lifecycle: 130 checks passed
exit 0
```

这些测试覆盖：状态迁移、幂等、seq 单调与保留上限、超时、peer-lost、崩溃恢复、无残留 timer/订阅者、Host 装配（`apply` 注册 6 tool + 发布服务 + 订阅 peer-lost）、以及 Client 纯 reducer。**注意**：它们用的是假 ctx，所以 F1/F2 在单测里不可见（见 §7）。

---

## 4. 双会话呼叫冒烟（真实 Host，16/16）

### 4.1 场景

真实 Host（base + web-app，随机端口）→ 真实 `ctx.agents.create()` 建 A/B → 用插件自己的 Host 服务（与 tool 同一 Hub）驱动：

```
$ node .verify/dual-session-smoke.mjs
[SMOKE] ok   host service sessionCall is published => typeof=object
[SMOKE] ok   call tools are registered => via ctx.tools.get
[SMOKE] live agents: session-probe-a-mxg0psbhw99h,session-probe-b-mxg0psbhw99h
[SMOKE] dial result: {"callId":"call-6c8a687c-84bc-4794-bb83-1028bed5c50f","state":"ringing","ringExpiresMs":120000,"peer":{"sessionId":"session-probe-b-mxg0psbhw99h","title":"session-probe-b-mxg0psbhw99h"}}
[SMOKE] ok   A dial returns ringing => call-6c8a687c-84bc-4794-bb83-1028bed5c50f
[SMOKE] ok   B's own Session log holds the RING (durable inbox splice) => [session-call] RING callId=call-6c8a687c-84bc-4794-bb83-1028bed5c50f from=session-probe-a-mxg0psbhw99h|session-probe-a-mxg0psbhw99h expiresAt=2026-12-09T11:03:29.200Z
[SMOKE] ok   the RING names this call => call-6c8a687c-84bc-4794-bb83-1028bed5c50f
[SMOKE] ok   B's inbox consumed the RING (its driver woke) => claimed=0
[SMOKE] ok   B accepts from its own session identity => active
[SMOKE] ok   A's own Session log holds CONNECTED => [session-call] CONNECTED callId=call-6c8a687c-84bc-4794-bb83-1028bed5c50f at=2026-12-09T11:01:30.802Z
[SMOKE] ok   message sequence is shared and monotonic => 1/2
[SMOKE] ok   B reads both messages in arrival order => 1:caller,2:callee
[SMOKE] ok   B's log received the MSG signal => searched B's own events
[SMOKE] ok   A hangs up the active call => ended/hangup-by-caller
[SMOKE] ok   B sees the HANGUP signal => searched B's own events
[SMOKE] ok   no pending call is left on either side => 0/0
[SMOKE] dial to unknown session threw: CALL_TARGET_UNKNOWN: CALL_TARGET_UNKNOWN: session-missing-mxg0psbhw99h
[SMOKE] ok   an unknown target is refused before any signal => CALL_TARGET_UNKNOWN
[SMOKE] B disposed; remaining agents: session-probe-a-mxg0psbhw99h
[SMOKE] dial after the callee agent was disposed: {"callId":"call-7dcf1b9a-11ad-45a5-8a0f-b16321acd917","state":"ringing","ringExpiresMs":120000,"peer":{"sessionId":"session-probe-b-mxg0psbhw99h","title":"session-probe-b-mxg0psbhw99h"}}
[SMOKE] ok   a call nobody can answer does not stay pending forever (missed path armed) => [{"callId":"call-7dcf1b9a-…","role":"caller",…,"state":"ringing",…}]
[SMOKE] SUMMARY 16/16 checks passed
```

按验收要求的时序逐段对照（观察到的行为，全部来自真实运行时）：

| 阶段 | 观察到的行为 | 结论 |
|---|---|---|
| A 呼叫 | `dial` 返回 `state=ringing`、`ringExpiresMs=120000`；记录持久化路径被调用（见 F5：落盘实际失败，退化为内存） | ✅ |
| **B 感知** | B **自己的 Session 事件日志**新增 `agent/inbox/spliced`，插入的正是 RING 文本（含 callId）；随后 `turn/start`，本批消息被 claim | ✅ **协议机制，不是读文件** |
| B 接听 | 以 B 的身份 `answer(accept)` → `active`；A 的日志随即出现 `CONNECTED` | ✅ |
| 互发 | A 发 → seq 1，B 发 → seq 2；B 侧 `list(callId)` 读到 `1:caller,2:callee`；A/B 双方日志都出现 `MSG` | ✅ |
| 挂断 | A `hangup` → `ended/hangup-by-caller`；B 日志出现 `HANGUP`；两侧 `pending` 均为空 | ✅ |
| 未知目标 | `dial` 抛 `CALL_TARGET_UNKNOWN`，未产生任何信令 | ✅ |
| 被叫 Agent 已销毁 | `dial` 仍返回 ringing：`resolveAgent` 走**冷 resume** 把 B 从持久化恢复并投递（这是 §1.3 边界 1 的预期行为）；无人接听时靠 120s 超时收尾 | ✅（但与 F3 相关） |

> 说明：冒烟是通过 Host 服务（与 tool 共用同一个 Hub）驱动的——这样验证的是**同一套状态机与同一条信令路径**，且不依赖模型是否听话；tool 的注册与参数另由 `ctx.tools.get()` 检查（`call_dial => object`）。

---

## 5. 信令可达性（核心命题）的直接证据

证明"被呼叫方靠自己被唤醒，而不是靠读共享文件"：

```
$ node .verify/wake-diagnostic.mjs
[WAKE] B status before dial: idle
[WAKE] dial: ringing call-30c910d5-3161-4ac1-9dc0-08388addd471
[WAKE] t+200ms  status=idle events=permission/preset,sandbox/mode,approval/policy,agent/inbox/spliced,turn/start,agent/inbox/spliced,turn/end
[WAKE] event 3 agent/inbox/spliced {"target":"next-turn","start":0,"inserted":[{"content":[{"type":"text","text":"[session-call] RING callId=call-30c910d5-… from=session-wake-a-mxg0qfsow|… expiresAt=2026-12-…
[WAKE] event 4 turn/start {"turn":1}
[WAKE] event 5 agent/inbox/spliced {"target":"next-turn","start":0,"removedCount":1,"inserted":[]}
[WAKE] event 6 turn/end {"turn":1,"reason":{"kind":"error","error":{"message":"agent \"session-wake-b-mxg0qfsow\" has no provider/model: …","code":"UNKNOWN"}}}
```

读法：

1. B 在 dial 前是 `idle`；
2. dial 后 B 的日志序列是 `inbox/spliced(RING)` → `turn/start(turn 1)` → `inbox/spliced(claim)` → `turn/end`；
3. 也就是说 `agent.followup()` 的 `wakeDriver` **真的替 B 开了一轮**，RING 进入了 B 的 prompt（随后该轮因探针里 B 没有配 model 而以 error 结束——这是探针环境限制，不是插件缺陷）；
4. 全程没有任何共享文件、`session_search`、事件总线投递参与。

**核心命题在真实运行时成立。**

---

## 6. "对方不可唤醒"边界与规格的一致性

| 边界（DESIGN §1.3） | 实测表现 | 与规格一致？ |
|---|---|---|
| 边界 1 空闲/冷会话可唤醒 | 空闲 B 被唤醒（§5）；Agent 被销毁后 dial 仍成功，`resolveAgent` 冷 resume 后完成投递 | ✅ |
| 边界 2 mid-turn 延迟 | 未构造长轮次（见 §8） | 未实测 |
| 边界 3 归档可能拒绝 | `createArchivedCheck` 探测 `workspace`/`workspaceRegistry.archivedSessionIds`（真实服务存在），归档会话行为仍未实测 | 部分（规格 §6-4 已声明未实测） |
| 边界 5 崩溃恢复 | **不成立**：domain 名 `session-call` 非法 → `storageDomain.open` 失败 → 静默退化内存（F5） | ❌（需修，见 F5） |
| 边界 6 唤醒≠立刻处理 | 规格已写明；实现用 `followup`（next-turn） | ✅ |

另有一条"无人可接"的观察（与 F3 相关）：对端 Agent 已销毁、且**没有任何 UI 订阅者**时，`dial` 仍然返回 `ringing`。规格希望"两平面都没到达就回滚"（`hub.js:504-509` 的补偿分支），但真实接线里该分支永远不触发（F3）。

---

## 7. 发现（按严重度；明确归属"规格错"还是"实现错"）

### F1 — 阻塞 — 实现错：`Config` 不是 Standard Schema，插件在真实 Host 里根本不挂载

- 位置：`dsh-session-call/index.js:44-52`
- 现象（原样副本启动）：

```
$ node .verify/run-profile.mjs probe-pristine
dsh: warning: 3 entries did not activate
session-call-probe (file:///…/.verify/pristine/index.js): TypeError: Cannot read properties of undefined (reading 'validate')
    at resolveConfig (…/@deepseek-ai/cordis/lib/index.js:246:45)
[PROBE:probe-pristine] sessionCall => undefined
[PROBE:probe-pristine] call_dial tool => undefined
```

- 根因：Cordis 的 `resolveConfig` 调用 `runtime.Config["~standard"].validate(config)`（`cordis/lib/index.js:246`）。真实插件用 `@deepseek-ai/schemastery` 的 `z.object(...)`（例：`dsh-schedule/src/index.ts` 的 `static Config: z<Config>`）；导出一个普通 JSON Schema 对象没有 `~standard`，于是 `undefined.validate`。
- 影响：**整个插件行不激活** → 6 个 tool 不存在、服务不存在、任何会话都拨不出去。这是交付物"装不上"的根因。
- 修复方向：改成 `@deepseek-ai/schemastery`（或任何实现 Standard Schema 的库）导出 `Config`；`package.json` 的 dependencies 相应增加该包（当前只有 `zod`）。

### F2 — 阻塞 — 实现错：`ctx.provide(name)` 返回的是 disposer，`set(service)` 反而把服务注销了

- 位置：`dsh-session-call/index.js:288-298`
- 现象（仅去掉 `Config` 后的副本，插件已激活、tool 已注册，但服务为空）：

```
$ node .verify/run-profile.mjs probe-cfgonly
dsh: warning: 2 entries did not activate
[PROBE:probe-cfgonly] sessionCall => undefined
[PROBE:probe-cfgonly] call_dial tool => object
```

- 根因：Cordis 的签名是 `provide(name, value?, check?)` 并返回一个**注销函数**（`cordis/lib/index.js:1384-1417`）。代码把返回值当 setter 用：`const set = ctx.provide(SERVICE_NAME); set(service)` → 实际执行的是"注销"，服务被立即移除，值永远是 `undefined`。
- 影响：人侧平面全灭 —— Client 半 `resolveFeed` 拿不到 `ctx.get('sessionCall')`，振铃横幅/通话芯片/接听·拒接按钮全都不会出现（只会按设计 warn 并降级到模型平面）。核心命题的"UI 即时补偿"（§1.3 边界 2 的补偿 a）因此失效。
- 修复方向：`ctx.provide(SERVICE_NAME, service)`（并在 effect 里保存/归还返回的 disposer），或 `provide(name)` 之后 `ctx.set(name, service)`（同 fiber 才允许）。

### F3 — 中 — 实现错：`dial` 的"两平面都没到达就回滚"分支不可达

- 位置：`lib/hub.js:188-196`（`#pushOne` 丢弃 `deps.push` 的返回值）+ `index.js:253-260`（`service.emit(...)` 的投递数被丢弃）
- 现象：`#pushOne` 只要不抛异常就 `return true`；`service.emit` 的返回值（订阅者数）从未回传，所以 `ui.callee` 恒为 `true`。于是 `hub.js:504` 的 `if (!modelOk && !ui.callee)` 永不成立。
- 影响：目标会话"模型投递失败 + 没有 UI 订阅者"时，`dial` 仍返回 `ringing`，要靠 120s 超时变 `missed`；`CALL_DELIVERY_FAILED` 分支（工具描述和代码注释都在承诺）实际不可达。冒烟中"对端 Agent 已销毁仍 ringing"即该路径（本例随后由冷 resume 兜住，但补偿判据本身失效）。
- 归属：实现内部不一致（DESIGN 未要求这个回滚，是实现自己加的补偿）。
- 修复方向：让 `service.emit` 返回的投递数冒泡到 `#pushOne`，`ui.callee = delivered > 0`。

### F4 — 中 — 规格错（实现照抄）：信令文本里的工具名与真实注册名不一致

- 位置：`lib/protocol.js:102-107`（RING 文本）与 `lib/protocol.js:125`（MSG 文本）；对应规格 `DESIGN.md:318-319`
- 现象：RING 正文写"调用 `call.answer({callId, decision:…})`"、"以 `call.list({callId})` 为准"，但真实注册名是 `call_answer` / `call_list`（`lib/tools.js:132,195`）。DESIGN §4.1（第 341-342 行）自己说过"实际注册名遵循实现期惯例，如 `call_dial`"，但 §3.4 的模板没改。
- 影响：被唤醒的模型按文本去调 `call.answer` 会得到"未知工具"，接听/补课指引失效（状态仍可由 `call_list` 自行发现，但这是在赌模型会自己找）。
- 归属：**规格错**（§3.4 模板），实现忠实复制；修复时两边一起改（模板改用真实注册名，或实现按注册名渲染）。

### F5 — 高 — 规格错（实现照抄）：`storageDomain` 域名 `session-call` 非法，崩溃恢复静默失效

- 位置：`lib/protocol.js:28`（`STORAGE_DOMAIN = "session-call"`）、`index.js:99-111`；对应规格 `DESIGN.md:340`（§4.1）与 `:385`（§5.5）
- 现象（用插件原样的 open 规格直连真实 storageDomain）：

```
$ node .verify/storage-diagnostic.mjs          # name: "session-call"
[STORE] facility: object open: function
[STORE] zod version: 4.6.6
[STORE] open/put FAILED: StorageError: invalid unit name 'session-call'

$ PROBE_DOMAIN=session_call node .verify/storage-diagnostic.mjs
[STORE] open ok
[STORE] put ok; entries: [["call-probe",{"callId":"call-probe",…,"state":"ringing"}]]
# 同时落盘：.verify/home/storages/session_call.json
```

- 根因：`dsh-storage` 的 `UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/`（`dsh-storage/src/backend.ts:10`），连字符非法。`createStorage` 把这个 `StorageError` 吞成 `logger.warn`（`index.js:108-110`），而 `ctx.logger` 在该装配下不写 stdout，于是"持久化失败"完全不可见。
- 影响：**DESIGN §1.3 边界 5 的崩溃恢复在真实 Host 里不存在**：通话状态只在内存，进程重启即丢；RING 重发、`recovered` 标记、retention sweep 全部失效（单测用的是假 storage，所以测不出来）。同时违反 §5.5"只用 `storageDomain:'session-call'`"的字面要求——这个名字本身就是非法的。
- 归属：**规格错**（域名字面不可用），实现照抄并吞错；修复需改规格为合法域名（如 `session_call`）并同步实现、文档、测试。

---

## 8. 未执行 / 未验证（诚实边界）

1. **没有把插件装进用户 profile 跑"两个模型 + 两个 GUI"的真人端到端**：F1/F2 使交付形态无法挂载；本报告的端到端是在隔离 Host 里用真实 Session/Agent + 插件修好 F1/F2 后的副本完成的。F1/F2 修复后，建议在临时 profile 复跑一次真人 GUI 版本。
2. **Client 半的 slot 名与 Host↔Client transport**：`shell.overlay` / `conversation.composer.dock` 仍是候选（规格 §6-3 已声明）；本次只确认 `client.js` 的模块外壳与 DSH `window.__ModuleLoader__.load({id,factory})` 契约一致、纯 reducer 逻辑有单测覆盖，未在浏览器里渲染过。
3. **mid-turn（B 正在长轮次）排队表现**：未构造真实长轮次（规格 §6-5 已列为未实测）。
4. **归档会话**：`workspaceRegistry.archivedSessionIds` 在真实装配中存在，但没有制造归档态去验证 `CALL_TARGET_ARCHIVED`（规格 §6-4 已列为未实测）。
5. **崩溃恢复的真实落盘/重放**：因 F5 只能验到"退化内存"，未能在真实后端上做重启恢复实验（修好 F5 后应补）。
6. 本报告的所有运行都以临时 `DSH_HOME` 隔离；未改动用户 profile、未注册任何插件、未触碰 `dsh-message-edit/`、`dsh-prompt-edit-src/`、`dsh-prompt-edit-patch/`。

---

## 9. 复现方式

```bash
cd C:/Users/congge/Documents/dsh/.verify
node run-profile.mjs probe-pristine   # F1：插件行不激活
node run-profile.mjs probe-cfgonly    # F2：激活但服务为空
node storage-diagnostic.mjs           # F5：invalid unit name 'session-call'
PROBE_DOMAIN=session_call node storage-diagnostic.mjs   # 同一规格，合法域名即可落盘
node wake-diagnostic.mjs              # 唤醒证据
node dual-session-smoke.mjs           # 16/16 双会话冒烟（probe 副本已修 F1+F2）
```

> `.verify/` 是验证脚手架，不属于交付物；交付物仍是 `dsh-session-call/` 下的 10 个文件 + 本报告。测试里对 `Config` / `provide` 的改动**只存在于 `.verify/` 的副本**，用于把缺陷与其它行为分离开，`dsh-session-call/` 内代码未被我改动。

---

## 10. 判定

**needs_revision。**

- 设计（DESIGN.md）与状态机实现**质量够高**：A1–A12 全绿，真实 Host 里已完成一次完整的 A 呼叫→B 感知→接听→互发→挂断，且"B 感知"是真实 `followup`→`wakeDriver`→`turn/start`，**不是读文件**——核心命题成立。
- 但交付形态现在还装不上：F1（Config）、F2（服务发布）为**阻塞**；F5（storageDomain 命名）使崩溃恢复形同虚设且规格本身写错；F4（信令文本工具名）会误导被唤醒的对方模型；F3（补偿判据不可达）让"无人可接"只能靠超时兜底。
- 建议：F1/F2/F3 由实现方修（都在 `dsh-session-call/` 内，改动面很小），F4/F5 先改 DESIGN.md 再同步代码与测试；修完按 §9 的 `probe-pristine`、`probe-cfgonly`、`storage-diagnostic`、`dual-session-smoke` 四项复验即可闭合。
