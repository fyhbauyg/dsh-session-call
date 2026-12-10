# VERIFY-ROUND2.md — 第 2 轮运行验证（对 t6 整改的复验）

> 执行者：verifier（t7）
> 对象：`dsh-session-call/` 当前工作树（t6 整改后）
> 上一轮：`dsh-session-call/VERIFY.md`（t4，判定 needs_revision，F1–F5）
> 结论：**pass** — F1–F5 全部闭合，且"B 感知"在真实 Host 上再次被证明是 `followup`→`wakeDriver`（非读文件）。仅剩 3 条不影响功能的观察（§6），其中 1 条建议在下一轮顺手修（测试不再依赖手工 `node_modules` 软链）。
> 环境：Windows / Node v24.11.0 / DSH 0.2.2-rc.5（`…\resources\app\dsh`）
> 隔离：`DSH_HOME=.verify/home`，未安装到任何用户 profile、未改用户 profile/会话；本轮只新增本报告，被测代码未改动。

---

## 0. 一页结论

| 项 | 上轮（t4） | 本轮（t7） |
|---|---|---|
| F1 `Config` 非 Standard Schema → 插件行不激活 | ❌ blocker | ✅ 已修：`probe` 启动 `sessionCall`/`call_dial` 均为 `object`，插件行不再出现在 did-not-activate |
| F2 `ctx.provide(name)` 当 setter → 服务未发布 | ❌ blocker | ✅ 已修：`sessionCall => object`，`subscriberCount()/subscribe()` 可用（F3 用例中实际收流） |
| F3 "两平面都没到达"回滚分支不可达 | ⚠️ medium | ✅ 已修：模型平面强制失败 + 0 订阅者时 `dial` 抛 `CALL_DELIVERY_FAILED` 且不留 pending；有订阅者时同一条件改为成功 ringing（9/9） |
| F4 信令文本工具名与注册名不一致 | ⚠️ medium（规格错） | ✅ 已修：§3.4 模板改为 `call_answer`/`call_list`，并新增命名规则段；`formatRing` 同步；测试断言注册名 |
| F5 域名 `session-call` 非法 → 崩溃恢复静默退化 | ⚠️ high（规格错） | ✅ 已修：`STORAGE_DOMAIN="session_call"`；真实后端 open/put/落盘通过；失败不再静默 |
| t6 额外修复：坏记录让整表恢复中断 | — | ✅ 已复验：注入缺时间戳的 ringing 记录后整表 2 行仍恢复，坏记录转 `ended/missed`，好记录保持 `ringing`（6/6） |
| 四命令 verify | 133/130 | ✅ 全部 exit 0：`node --check` ×2、smoke **147**、call-lifecycle **155** |
| 双会话真实冒烟 | 16/16 | ✅ 16/16（同一套检查，插件为整改后代码） |

---

## 1. 四条 verify 命令（原样执行）

```
$ cd C:/Users/congge/Documents/dsh
$ node --check dsh-session-call/index.js
exit=0
$ node --check dsh-session-call/client.js
exit=0
$ node dsh-session-call/test/smoke.mjs
  ok   unload detaches the peer-lost listener (expected false, got false)
smoke: 147 checks passed
exit=0
$ node dsh-session-call/test/call-lifecycle.mjs
  ok   hub disposal clears every armed timer (expected 0, got 0)
call-lifecycle: 155 checks passed
exit=0
```

> 复现前提：`dsh-session-call/node_modules` 目前是指向 app 运行时的**手工软链**（t6 为了解析 `@deepseek-ai/schemastery` 创建）。抓住这一点做了下面的"清洁树"实验（§6-O2）。

---

## 2. F1 / F2 复验：真实 Host 能装载、服务能发布

```
$ node .verify/run-profile.mjs probe
dsh: warning: 2 entries did not activate
open-in-app (@deepseek-ai/dsh-host-open-in-app): TypeError: environment.getFrom is not a function
directory-picker (@deepseek-ai/dsh-host-directory-picker-auto): TypeError: environment.getFrom is not a function
[PROBE:probe] sessionCall => object
[PROBE:probe] call_dial tool => object
```

- 上轮同一探针是 `3 entries did not activate` 且 `sessionCall => undefined / call_dial => undefined`；本轮插件行已**从"未激活"名单消失**，只剩 2 条与本插件无关的探针环境噪声（`environment.getFrom`，本进程自造 env 层缺该方法，非插件问题）。
- `@deepseek-ai/schemastery` 已装 3.19.0，`package.json` 的 `^3.19.0` 与之匹配；`Config` 默认值实际生效（dial 返回 `ringExpiresMs=120000`）。

---

## 3. F5 复验：真实后端读写 + 磁盘落盘

```
$ node .verify/storage-roundtrip.mjs
[RT] storageDomain.get('session_call') => open
[RT] sessionCall service => object
[RT] sessions => ["session-probe-b-…","session-probe-a-…","session-wake-b-…","session-wake-a-…"]
[RT] dial => ringing call-cf95b29b-84ca-4b38-b995-b5603cbaec4e
[RT] on-disk unit => session_call rows => ["call-01dc92a7-…","call-b101bab5-…","call-31c0dcd0-…","call-cf95b29b-…"]
[RT] record state => ringing
```

即：域 `session_call` 在真实 JSON 后端打开成功、`dial` 的记录确实写到 `DSH_HOME/storages/session_call.json`（`unit.name=session_call`、该行 `state=ringing`）——t4 说的"崩溃恢复形同虚设"已不成立。
负向对照仍保留：`node .verify/storage-diagnostic.mjs`（脚本里仍写死旧名 `session-call`）继续报 `StorageError: invalid unit name 'session-call'`，说明修的正是名字而不是把校验绕过去。

---

## 4. 双会话冒烟（真实 Host，整改后代码，16/16）

```
[SMOKE] ok   host service sessionCall is published => typeof=object
[SMOKE] ok   call tools are registered => via ctx.tools.get
[SMOKE] live agents: session-probe-a-mxg18fjxv8c5,session-probe-b-mxg18fjxv8c5
[SMOKE] dial result: {"callId":"call-b101bab5-aced-40c2-af2b-b8986a37f839","state":"ringing","ringExpiresMs":120000,…}
[SMOKE] ok   A dial returns ringing
[SMOKE] ok   B's own Session log holds the RING (durable inbox splice) => [session-call] RING callId=call-b101bab5-… from=session-probe-a-… expiresAt=2026-12-09T11:17:59.231Z
[SMOKE] ok   the RING names this call
[SMOKE] ok   B's inbox consumed the RING (its driver woke)
[SMOKE] ok   B accepts from its own session identity => active
[SMOKE] ok   A's own Session log holds CONNECTED => [session-call] CONNECTED callId=call-b101bab5-… at=2026-12-09T11:16:00.791Z
[SMOKE] ok   message sequence is shared and monotonic => 1/2
[SMOKE] ok   B reads both messages in arrival order => 1:caller,2:callee
[SMOKE] ok   B's log received the MSG signal
[SMOKE] ok   A hangs up the active call => ended/hangup-by-caller
[SMOKE] ok   B sees the HANGUP signal
[SMOKE] ok   no pending call is left on either side => 0/0
[SMOKE] dial to unknown session threw: CALL_TARGET_UNKNOWN: CALL_TARGET_UNKNOWN: session-missing-mxg18fjxv8c5
[SMOKE] ok   an unknown target is refused before any signal
[SMOKE] ok   a call nobody can answer does not stay pending forever (missed path armed)
[SMOKE] SUMMARY 16/16 checks passed
```

时序逐段（全部来自真实运行时）：A dial→ringing → **B 自身 Session 日志出现 `agent/inbox/spliced`(RING)** → B accept→active（A 日志出现 CONNECTED）→ 双向 MSG（seq 1:caller / 2:callee，双方日志均有）→ A hangup→`ended/hangup-by-caller`（B 日志出现 HANGUP）→ 两侧 pending 0/0。

### 4.1 唤醒证据（核心命题）

```
$ node .verify/wake-diagnostic.mjs
[WAKE] B status before dial: idle
[WAKE] dial: ringing call-a0a8013a-66a5-429b-9d35-96f8452f4143
[WAKE] t+200ms status=idle events=permission/preset,sandbox/mode,approval/policy,agent/inbox/spliced,turn/start,agent/inbox/spliced,turn/end
[WAKE] event 3 agent/inbox/spliced {"target":"next-turn","start":0,"inserted":[{"content":[{"type":"text","text":"[session-call] RING callId=call-a0a8013a-…
[WAKE] event 4 turn/start {"turn":1}
[WAKE] event 5 agent/inbox/spliced {"target":"next-turn","start":0,"removedCount":1,"inserted":[]}
[WAKE] event 6 turn/end {"turn":1,"reason":{"kind":"error","error":{"message":"… has no provider/model …"}}}
```

`idle` → `inbox/spliced(RING)` → `turn/start` → claim → `turn/end`：被叫方被 `wakeDriver` 真正叫醒，RING 进入其 prompt。`turn/end` 的 error 来自探针未给 Agent 配 model，与插件无关。全程无共享文件、无 `session_search`、无事件总线投递。

---

## 5. F3 / 额外修复的专项复验

### 5.1 F3：回滚判据现在真的会触发（9/9）

用 `probe-nodeliver`（唯一改动：`createDeliver` 在 `PROBE_DELIVER_FAIL=1` 时抛错，其余为原样代码）：

```
[F3] ok   service published => object
[F3] ok   no UI subscriber yet => 0
[F3] ok   dial with neither plane throws => CALL_DELIVERY_FAILED: CALL_DELIVERY_FAILED: neither signaling plane reached session-f3-b-…
[F3] ok   the error is CALL_DELIVERY_FAILED
[F3] ok   a failed dial leaves no pending record => []
[F3] ok   dial succeeds when only the UI plane is reachable => ringing
[F3] ok   the subscriber received call/state(ringing) => call/state:ringing,call/state:ringing
[F3] ok   the ringing call is pending for the caller => ["ringing"]
[F3] ok   unsubscribe drops the subscriber => 0
[F3] SUMMARY 9/9 checks passed
```

两半都验到：**无人可感知 → 抛错且回滚（无残留记录）**；**只有人侧平面可达 → 呼叫成功**（补偿语义成立）。

### 5.2 坏记录恢复（t6 额外修复，6/6）

向真实 `storages/session_call.json` 注入一条**缺 `createdAt`/`ringExpiresAt`** 的 `ringing` 记录 + 一条合法 `ringing` 记录后启动真实 Host：

```
[REC] ok   host booted with the malformed record on disk
[REC] ok   the whole table still recovered (no aborted recovery) => rows=2
[REC] ok   the malformed ringing record is present => {"callId":"call-bad-…","state":"ended","outcome":"missed"}
[REC] ok   the malformed record was resolved, not left ringing => ended
[REC] ok   the malformed record ended as missed => missed
[REC] ok   the well-formed ringing record still recovered => ringing
[REC] SUMMARY 6/6 checks passed
```

即上轮未发现的 `RangeError: Invalid time value` 整表中断已被修复，且**好记录不会被坏记录连累**。

---

## 6. 残余观察（均不阻塞；第 2 条建议下一轮顺手处理）

**O1（低）文档/注释与实现不一致**
- `index.js:28` 头部注释仍写 `persistence → storageDomain:'session-call'`（实现已是 `session_call`）。
- `index.js:31-34` 仍称"只静态 import 自己的 `./lib/*`，`node --check` 与离线测试不需要 `@deepseek-ai/*` 解析"——现在 `import z from "@deepseek-ai/schemastery"` 是顶层静态导入，这句话已不成立（也正因如此才需要 §6-O2 的软链）。
- `index.js:143` 新增的 `mode()` 存储诊断访问器目前没有任何调用方（可能是给后续诊断留的口子）。

**O2（中）测试不是自足的：手工 `node_modules` 软链**
- 现状：`dsh-session-call/node_modules` 是指向 `C:\Users\congge\AppData\Local\Programs\DeepSeek Harness\resources\app\dsh\node_modules` 的 junction（19:07 由 t6 创建，未在 `package.json` 的 `files` 里，也不属于任何安装流程）。
- 实验（把软链改名后原样跑 smoke）：

```
$ mv node_modules .nm-probe && node test/smoke.mjs
  … code: 'ERR_MODULE_NOT_FOUND'   (解析 @deepseek-ai/schemastery 失败)
$ mv .nm-probe node_modules
```

- 影响：交付目录一旦按 `files` 打包、或在别的机器/CI 上干净检出，**四条 verify 会直接失败**（本条命令本身能跑通，靠的是这条本机软链）。功能上不影响 profile 安装（pnpm 会装 `@deepseek-ai/schemastery`），但"验证可复现"这一条被削弱。
- 建议（任一）：把 `Config` 拆到一个可被测试 stub 的模块 / 测试只 import `lib/*` 而不 import `index.js` / 在仓库里给一个 `devDependencies` 安装步骤并删掉这条机器相关软链。

**O3（未验证，沿用 t4）** Client 半 slot 名与 Host↔Client transport 仍未在真实 profile 里渲染过；归档会话、mid-turn 长轮次排队、`prompt()` 进程内语义同属未实测（DESIGN §6 已声明）。本轮只确认 `resolveFeed` 依赖的 `sessionCall` 服务已真实存在。

---

## 7. A1–A12 复核（t6 改过 §3.4 / §4.1 / §5.5，重新逐条核对）

| 项 | 复核结果 | 证据 |
|---|---|---|
| A1 时序完整 | ✅ | §2.2 时序图 + §2.3 步骤 1–8 未变 |
| A2 选型有据 | ✅ | `grep -cE ':[0-9]+' DESIGN.md` = **48**，§1.2 十行完整 |
| A3 边界显式 | ✅ | §1.3 六个边界（`grep '^\*\*边界'` 命中 6 处），边界 5 已补"域名非法则退化为内存并 warn" |
| A4 禁用读记忆 | ✅ | §0（行 25）/§1.4（行 123）/§1.2 第 10 项 |
| A5 寻址明确 | ✅ | `call-${randomUUID()}`、`sessionController.list`、`currentInitiator` 齐备（§3.1–§3.4） |
| A6 tool 表可执行 | ✅ | §4.1 六 tool 五列非空；注册名 `call_sessions…call_hangup` 与实现一致 |
| A7 UI 触发点明确 | ✅ | §4.2 三类 UI + `call/state`/`call/message`；slot 仍标注"候选、实现时现查" |
| A8 隔离声明 | ✅ | §5 八条，点名两既有插件/profile/log/storageDomain；域名字面已更新为 `session_call`（§4.1 行 344、§5.5 行 401） |
| A9 迁移触发者 | ✅ | §2.1 每行带触发者 |
| A10 参数成文 | ✅ | §2.4 五参数；实现 `protocol.js` 数值一致（120000/4000/200/7/2），`Config` 默认值也一致 |
| A11 实测退路 | ✅ | §6-1 prompt() 未验证 + 默认 `resolveAgent + followup`；实现 `createDeliver` 一致 |
| A12 信令判据可复验 | ✅ | §1.1 四种信令均"入 inbox + wakeDriver"或"Host 推 Client"；§3.4 新增命名规则段，文本用注册名 |

实现侧结构复核（未回归）：6 tool 名/参数/错误码不变；状态与 outcome 集合不变；身份仍取 `currentInitiator`（tool 无 `from`）；文件范围仍只在 `dsh-session-call/`（本轮我只新增 `VERIFY-ROUND2.md`）。

---

## 8. 判定与建议

**pass。**

- t4 的 F1–F5 全部闭合，且每一条都用**真实 Host 运行证据**而不是读代码确认：插件行能激活、服务能发布、真实后端能落盘、回滚判据能触发、信令文本用注册名。
- 核心命题（"B 如何知道我在呼叫它"）再次在真实运行时被证明：`followup → wakeDriver → turn/start`，RING 进入对方 prompt，非读文件。
- 仅余 O1（注释陈旧）、O2（测试依赖机器相关软链，建议下一轮修）、O3（Client 渲染等既定未验证项）。这三条都不影响 t5 对"信令可达性"的评审结论。

复现清单（脚本在 `.verify/`，日志 `round2-*.log`）：

```bash
node .verify/run-profile.mjs probe          # F1/F2：sessionCall / call_dial => object
node .verify/storage-roundtrip.mjs          # F5：真实后端 open/put/落盘
node .verify/dual-session-smoke.mjs         # 双会话 16/16
node .verify/wake-diagnostic.mjs            # wakeDriver 唤醒证据
node .verify/f3-guard.mjs                   # F3：9/9
node .verify/recovery-check.mjs             # 坏记录恢复 6/6
```
