# dsh-advisor

**有硬约束力的第二模型复核门禁。** 把「关键节点必须请第二个模型复核」从提示词自觉变成**代码强制**：

- 注册一个模型可调用的工具 **`advisor`**：把当前会话上下文（cwd + 最近对话 + 你给的 `focus`）交给第二个模型复核，返回 `通过 / 有条件通过 / 不通过` + 问题清单 + 建议动作；`不通过` 时裁决写在返回文本的**第一行**。
- 在 `tools/pre-execute` 上**硬拦** `write` / `edit` / `bash`（名单可配）：**本回合还没成功调用过 advisor** → 直接 `{ kind: 'deny', reason }`，reason 写清「这是本机 dsh-advisor 的硬规则」以及失败时怎么办。
- 回合状态：**复核一次 = 本 turn 内持续有效**（`agent/pre-step` 不再按 step 复位，只在 turn 推进时复位）；同一 turn 内 `advisor` 调用上限默认 5（提示用，不据此拦截）。
- **复核跑不起来不卡任务**（2026-10-10 新增）：主路由失败一次 → 插件**内部自动**改用备用模型（不打扰用户、不弹对话框）；备用也失败 → 按 fail-open 放行，并在一个**有界时间窗**内不再白等超时。

纯 JS、**零 npm 依赖、无构建步骤**：host 半边（门禁 + 工具 + 三条本地路由）＋ 一个 client 半边（「设置 → 插件」里的 Advisor tab，可选）。

---

## 硬规则语义

| 情形 | 行为 |
|---|---|
| `write` / `edit` / `bash` 且本 turn 未复核 | `mode: "deny"` → `{kind:'deny', reason}`；`mode: "ask"` → `{kind:'ask', reason, displayReason}` |
| 工具不在 `enforceTools` 名单（如 `read`） | 放行（本来就不拦，与 fail-open 无关） |
| 会话正被 `dsh-card-summon` 召唤（角色扮演中）且 `skipWhenCardSummoned: true` | 放行并计 `cardSummonSkips`；`advisor` 工具在该会话**直接退役**（`when` 谓词 false，不进工具表、不占声明、不花调用） |
| 召唤状态读不到（文件缺失 / 坏 JSON / 无该会话记录 / 取不到会话 id） | **照旧复核**（半开边界：读不到 ≠ 免审） |
| 低风险直通：目标命中 `exemptPaths`（默认 `/tmp/**`、`/private/tmp/**`） | 放行并计 `lowRiskSkips`。**新建** `write` 免审；覆盖已有文件的整篇 `write` 另受 `forceReviewOverwrite` 约束 |
| 低风险直通：`edit` 的 `old_string + new_string` 合计 ≤ `exemptEditMaxChars`（默认 400） | 放行并计 `lowRiskSkips`；`0` = 关掉这条 |
| 目标命中 `forceReviewPaths`（profile / 本地插件 / state、任一 `AGENTS.md` / `SKILL.md` / skill / hook、凭据与密钥） | **始终复核**，优先级高于上面两条免审 |
| `write` 覆盖**已存在**文件且 `forceReviewOverwrite: true`（默认） | 复核（整篇覆盖不可逆）。这也是「/tmp 下改写同一个探针脚本仍会等一轮」的原因 |
| 相对路径 / 取不到 `file_path` / 路径解析异常 | **不免审**，照旧复核（拿不准就审一次） |
| `mode: "off"` 或 `enabled: false` | 全部放行 |
| 已成功复核一次（同一 turn） | 放行（本 turn 内持续有效） |
| turn 推进（`agent/pre-step` 的 turn 变化） | 复位 reviewed / 计数 / 一次性 pass；`cooldownUntil` **不**在这里清（它按时间自限） |
| **基础设施失败**（超时、`TRANSPORT`、`NO_ADAPTER`、模型不存在、流被截断、空文本、拿不到路由） | 先换备用路由再试一次；**备用也失败** → `failOpen: true`（默认）返回「已放行」说明并放行；`failOpen: false` 如实抛错、门继续拦 |
| **语义失败**（模型回了话，但第一行不是可解析裁决 = 格式异常 / 无法判断） | **不换备用、不放行**：计入 `failures`、继续拦，到 `maxFailures` 才放开 |
| 会话主动取消（`signal.aborted`） | 如实抛错；不算故障，既不换备用也不放行 |
| 复核持续失败次数 ≥ `maxFailures` | 放行（防死锁），拒绝理由里会说明这条出路 |
| 门禁**自己**内部抛错（读配置 / 取状态 / 冷却判断） | 兜底放行并计 `gateErrors` —— 插件坏了绝不能锁死用户 |

### 低风险直通：顺序即语义

2026-10-22 起因实测加入（48h / 148 份会话流 / 226 组「复核 → 首个写动作」）：大量复核花在同模板改章号的例行写入（325 字符）、`/tmp` 一次性探针脚本、记忆与文档上，每笔都要等一轮第二模型（本机 20~60 秒）纯属空转。

判定顺序**固定为**（`lowRiskDecision()`，实现见 `lib/index.js`）：

1. `forceReviewPaths` 命中 → 复核
2. `forceReviewOverwrite` 且 `write` 覆盖已存在文件 → 复核
3. `exemptPaths` 命中 → 直通（计 `lowRiskSkips`）
4. `edit` 改动量 ≤ `exemptEditMaxChars` → 直通（计 `lowRiskSkips`）
5. 其余 → 复核

两处边界刻意做成**半开**：

- 强制清单用 `some`（路径的任一形态命中就审），免审用 `every`（**归一后的两种形态都命中才免**）。目标路径会先展开 `~` 再 `realpath`（文件不存在时解析父目录），所以 `/tmp/x` 与 `/private/tmp/x`、以及「`/tmp` 下的软链接指向 `~/.dsh/profiles`」这类别名都不会漏判 —— 自测 A21 的 ⑦ 锁死这一条。
- 相对路径一律不免审：宿主进程 cwd 与被调用工具的 cwd 不是一回事，猜出来的路径可能指向别处。

已知代价（刻意的，不是 bug）：`forceReviewOverwrite` 开着时，`/tmp` 下**覆盖**已有脚本仍会复核一次。想连这个也免掉就关掉该开关 —— 面板的开关说明里写清了后果。

### 两类失败为什么要分开

`fail-open` 解决的是「复核**基础设施**坏了，别把活儿卡死」；不是「模型不同意但没说好」。
如果把「格式异常 / 无法判断」也算失败，就会把**模型想拒绝**降级成静默放行 —— 那是绕过门禁，不是容错。
所以语义失败保持原样 fail-closed：继续拦，只受 `maxFailures` 逃生口约束。

### fail-open 的放行范围（刻意做窄）

放行范围由**两个**旋钮共同限定（纯时钟太粗 —— 一次故障不该把这个 agent 接下来 60 秒的全部写权限都交出去）：

- `failOpenCooldownMs`（时间窗，默认 60000）
  - `> 0`：这段时间内对**同一 agent** 的被拦工具直接放行 —— 免得每一笔写都再白等「主 60s + 备 60s」。窗口**按时间**复位、不看 turn，所以一次失败不会误放开整回合。
  - `= 0`：只放行**紧接着的那一个动作**，下一笔仍要求复核。
- `failOpenMaxAllows`（窗内笔数上限，默认 25；`0` = 不设上限）
  - 用完即恢复拦截 → 模型必须再调 `advisor` → 又是一次 infra 失败 → 重新开窗（预算重置）且 `failures` 继续累积 → 到 `maxFailures` 走 `softAllow` **收敛**。
  - 因此「复核彻底坏了」的最坏代价是**有界**的：`failOpenMaxAllows` 笔放行 + 最多 `maxFailures` 轮白等，且必然不阻塞对话（自测 22 锁死这条收敛路径）。

**「内部自动切换」是真的静默**：切换发生在插件里，用户与对话框都不参与；但**不隐瞒** —— 由备用完成时裁决末尾会标一行
`（主路由失败，本次由备用模型完成复核：primary … → error；backup … → ok）`，
面板的运行状态里也有「切到备用 / 失败放行」计数与最近记录（`via`、`routes`）。

## 配置

默认值内建；可选覆盖文件 `~/.dsh/state/dsh-advisor/config.json`（启动后可改，**10 秒缓存**，`apply` 的 options 传入时立即失效重读；设置面板走的就是这个文件）：

```json
{
  "enabled": true,
  "enforceTools": ["write", "edit", "bash"],
  "mode": "deny",
  "enforcePresets": [],
  "skipWhenCardSummoned": true,
  "exemptPaths": ["/tmp/**", "/private/tmp/**"],
  "exemptEditMaxChars": 400,
  "forceReviewPaths": [
    "~/.dsh/profiles/**",
    "~/.dsh/local-plugins/**",
    "~/.dsh/state/**",
    "**/AGENTS.md",
    "**/SKILL.md",
    "~/.dsh/skills/**",
    "~/.dsh/hooks/**",
    "**/.env", "**/.env.*", "**/*.pem", "**/*.key",
    "**/id_rsa*", "**/*credential*", "**/*secret*", "**/*token*", "**/auth.json"
  ],
  "forceReviewOverwrite": true,
  "maxPerTurn": 5,
  "maxFailures": 3,
  "reviewerTimeoutMs": 60000,
  "provider": "",
  "model": "",
  "reviewerReasoningEffort": "",
  "backupProvider": "",
  "backupModel": "",
  "backupReasoningEffort": "",
  "failOpen": true,
  "failOpenCooldownMs": 60000,
  "systemPromptExtra": ""
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` = 完全停用；**advisor 工具从注册表里直接摘掉**（面板保存后当场摘，下一步 prompt 里就没有它），不是"调用时回一句已停用"。两条通道：宿主认 `tools.register` 的第二参 `{when}` 就按步剔除；不认（见「已知限制 10」）就靠插件自己调 disposer —— 结果一样，工具不出现 |
| `enforceTools` | `["write","edit","bash"]` | 被门禁拦的工具名 |
| `mode` | `"deny"` | `deny`（默认） / `ask`（转人工确认） / `off`（全放行） |
| `maxPerTurn` | `5` | 每个 turn 的复核次数（只用于提示与剩余次数显示，不据此拦截） |
| `maxFailures` | `3` | 复核连续失败到此数才放行；**关掉 fail-open 时这是唯一的不死锁出口** |
| `reviewerTimeoutMs` | `60000` | **单个模型**的硬超时（1000..300000 ms）。⚠ 配了备用时最坏耗时 = 2 × 该值 |
| `provider` / `model` | `""` | 留空 = 跟随当前 agent 的会话路由；两者都写才覆盖 |
| `reviewerReasoningEffort` | `""` | 复核的思考档位；`""` = 跟随 provider 默认（**保留思考**）。DeepSeek：`off/low/high/max` |
| `backupProvider` / `backupModel` | `""` | 备用复核路由；**两个都留空 = 不启用备用**。只填一半会被设置面板拒掉（免得存下半个备用、运行时静默不生效） |
| `backupReasoningEffort` | `""` | 备用的档位；`""` = 沿用主档位 |
| `failOpen` | `true` | 复核**跑不起来**时放行而不是卡住（语义失败不受影响） |
| `skipWhenCardSummoned` | `true` | 会话正在被 `dsh-card-summon` 召唤（角色扮演）时**自动跳过门禁**；判定只读对方公开状态 `~/.dsh/card-summon/summons.json`（`DSH_CARD_SUMMON_STATE` 可覆盖），解除召唤后下一笔写操作立即恢复 |
| `failOpenCooldownMs` | `60000` | 放行冷却窗（0..600000 ms）；`0` = 只放行紧接着的一个动作 |
| `failOpenMaxAllows` | `25` | 一个窗口内最多让过几笔（0..1000）；用完即恢复复核。`0` = 不设上限（纯看时钟） |
| `exemptPaths` | `["/tmp/**","/private/tmp/**"]` | **低风险免审路径**（glob，支持 `~` 与 `**`）。macOS 的 `/tmp` 是 `/private/tmp` 的软链接，两条都要写 |
| `exemptEditMaxChars` | `400` | `edit` 的 `old_string + new_string` 合计 ≤ 此值直接放行。`0..100000`，`0` = 关掉这条 |
| `forceReviewPaths` | 见上 16 条 | **始终复核**的路径：profile / 本地插件 / state、`AGENTS.md` / `SKILL.md` / skill / hook、凭据与密钥。优先级高于免审路径 |
| `forceReviewOverwrite` | `true` | `write` 覆盖**已存在**文件（整篇覆盖、不可逆）一律复核。开着时 `/tmp` 下改写已有脚本仍会复核 |
| `systemPromptExtra` | `""` | 追加到复核系统提示词末尾（最多 2000 字符） |

**档位名不做枚举**：只做形状校验（字母/数字/`_`/`-`，≤32），因为合法档位由 provider 决定；写死枚举会在换 provider 后把真档位静默拒掉。
若备用的默认档位不支持主档位（如主 `max`、备只到 `high`），插件先用 `resolveModelInfo`（本地查表）核一遍，**去掉档位**用备用自己的默认档复核并标明，而不是整条链白失败一次。

**容错**：文件不存在、JSON 损坏、字段类型不对、字段缺失 —— 一律落回默认值，**从不报错**。路径可用环境变量 `DSH_ADVISOR_CONFIG` 覆盖（自测用它隔离）。

## 设置面板（「设置 → 插件 → Advisor」）

client 半边把旋钮搬进宿主设置页：**复核模型（provider + model + 思考档位）**、**备用复核模型（同三件套）**、**生效模式（按 agent preset 收窄）**、**低风险直通（免审路径 / 小改动阈值 / 强制复核清单 / 覆盖写开关）**、**复核失败时放行（fail-open）开关 + 冷却窗 + 窗内笔数**、启用开关、门禁模式、覆盖工具、每回合上限 / 失败逃生口 / 复核超时、附加复核要求，以及运行状态（已复核 / 被拦下 / 复核失败 / 切到备用 / 失败放行 / 窗内让过（笔）/ 召唤免复核（笔）/ **低风险免审（笔）** / 未知模式跳过 / 门禁内部错误 + 最近 3 条裁决摘要，含「由备用完成」「试过几个路由」标注；数字来自宿主内存，重启清零）。

- **低风险直通（2026-10-22 新增）**：四个键 `exemptPaths` / `exemptEditMaxChars` / `forceReviewPaths` / `forceReviewOverwrite`，语义与判定顺序见上面「低风险直通：顺序即语义」。
  - 这是**降低门禁强度**的改动，所以每个放行口径都单独计数（`lowRiskSkips`）并在面板可见 —— 面板上「低风险免审（笔）」持续增长才是它真在工作，而不是插件坏了。
  - ⚠ 这四个键同样在 **host 半边**：旧代码的 `sanitizePatch` 对未知键静默忽略，面板用「`defaults` 里是否有 `exemptEditMaxChars`」识别旧代码并标红提示必须完全重启 DSH（刷新页面不够）。

- **生效模式（2026-10-11 新增）**：`GET /dsh-advisor/presets` 拉宿主模式清单（`ctx.agentPresets.remoteExportList()`），渲染成可勾选的 chip。
  - 语义只有一个：`enforcePresets = []` → **所有模式都门禁**；非空 → **只有列出的模式门禁**，其余模式（例如「写作模式」）里 advisor 工具**直接退役**（`when` 谓词 false，不进工具表），门禁也直通。
  - ⚠ 面板上「取消全部勾选」= 回到所有模式都门禁，**不是关掉**；要真关掉走「门禁模式 → 只观察」。点「只在指定模式」时默认**全选**（用户再取消不要的），因为默认只勾第一个等于「只拦那一个、其余全放行」，方向相反。
  - ⚠ 这条开关在 **host 半边**：旧代码收到 `enforcePresets` 会**静默丢弃**（实测 `rejected: []`、回显无此键、磁盘不写）。面板因此用「`/presets` 是否返回 `presets` 数组」识别旧代码并直接标红提示必须重启，不让用户以为已经生效。
- **读当前模式的正解**：Session 投影 `agentPreset` 优先，`session.header.agentPreset` 只做兜底。源码 `packages/preset/agent-preset-registry/src/session.ts` 明写「重建读投影，绝不只读 header」——`dsh-preset-hotswap` 切换后的中间态只有投影前移，读 header 会拿创建时的旧值误判。服务一律 `ctx.get(...)` 软取（属性访问在未 inject 时会抛 `cannot get property …`）。
- **召唤角色卡的会话免复核（2026-10-20 新增）**：`skipWhenCardSummoned`。角色扮演里每写一段正文都要先等一轮第二模型复核（本机实测 20~60 秒），对剧情质量没有任何判断价值，所以召唤中的会话直接放行。
  - **判定方式**：只读 `dsh-card-summon` 的公开落盘状态 `~/.dsh/card-summon/summons.json`（会话 id → 召唤记录），**不改、不写**对方的文件；`DSH_CARD_SUMMON_STATE` 与它的 `lib/state.js` 同名同语义（测试隔离）。
  - **会话 id 口径**：按 card-summon 写入时的同一顺序取 `agent.sessionId ?? agent.session.header.id ?? agent.id`，两边 key 必须对得上（真实宿主里是 `session-<uuid>`）。
  - **三条不跳过**（缺一不可）：配置关、取不到会话 id、状态表读不到或表里没有本会话（含坏 JSON、已解除召唤）。只有「确实读到一条带 `fullPath` 的记录」才免审 —— **读不到不等于免审**，异常一律走原门禁。
  - **缓存**：只缓存文件内容（key = 解析后路径 + mtime），**不缓存判定结论** —— 解除召唤后下一笔写操作就恢复门禁。路径必须进缓存 key，否则切了 `DSH_CARD_SUMMON_STATE` 会复用上一份文件的记录（误免他人会话的那种 bug）。
  - **可观测**：面板运行状态里有「召唤免复核（笔）」计数；`advisor` 工具在召唤会话里**整条退役**（`when` 谓词 false），模型连"要不要复核"这个选项都看不到，不会白调一次再吃一句「角色扮演跳过」。
- **限定了模式但读不到模式**（web / 子会话等）→ 按**不门禁**处理，但计入 `stats.presetUnknownSkips` 让面板可见。反向选择（未知就拦）会在没有 `sessionProjections` 的环境里把门禁悄悄加强甚至卡死；代价是这类会话里门禁失效，所以必须可见而不是静默。
- **headless / web profile 里 `agentPresets` 不存在**（实测），`/presets` 因此回 `{presets: [], error}`，面板退化成一个手填模式 id 的输入框，而不是空白或 500。
- **模式显示名（中文）**：官方内置 preset（standard / ptc / minimal / cordis）的声明**不带 name**，`/presets` 只回 id —— 中文名在官方 `ui-agent-preset` 的 **client 侧 i18n 字典**里（`locales.ts` zh L95-101 / en L50-59），宿主 API 拿不到。所以面板内置一份 fallback 映射，优先级 = **宿主给的 name**（如本机 profile 声明的「写作模式」「视频模式」）> 内置表 > 裸 id。语言取官方同步的 `<html lang>`（`client/locale/src/client/index.ts:150-152`；应用内切语言时它会变，比 `navigator.language` 准），读不到 lang 时按中文（面板文案本来就全是中文）。清单外的 id（本机投影出现过 `cron`）**保留 id 并标「（未识别）」，不编造名字**；chip 的 hover title 始终带 id，因为配置值与日志里用的是 id。
- **布局**：说明与 chips 走 `.dsh-ad-row--stack`（纵向堆叠，chips 换行左对齐）。⚠ 别给 `.dsh-ad-chips` **本体**加 `flex:0 0 auto` + `justify-content:flex-end` —— 那会把左侧说明压成一列两三个字的窄栏（真机截图踩过）；覆盖只写在 `--stack` 作用域内，避免连带影响其它卡片。

- **换更强的模型**：Provider 选一个具体值 → Model 下拉自动拉该 provider 的模型清单（`GET /dsh-advisor/models?provider=<id>`，惰性、可能慢；拉不到时可手填模型 id，失败处给「重试」按钮）。两边都留空 = 跟随当前会话的模型路由。
- **主备各选各的 provider**：模型清单**按 provider 缓存**（不是"当前 provider 一份"），所以主路由选 A 家、备用选 B 家时，两边的档位下拉都拿得到自己那家的 efforts。
- 数据通道（host 侧四条 localhost 路由）：

  | 方法 | 路径 | 说明 |
  |---|---|---|
  | `GET` | `/dsh-advisor/config` | `{ config, defaults, providers, stats }`（不含凭据） |
  | `GET` | `/dsh-advisor/presets` | `{ presets: [{id,name?,isDefault?,order?}], error? }` —— 模式清单（30s 缓存）；`agentPresets` 未组装时回空清单 + error，**也 200** |
  | `GET` | `/dsh-advisor/models?provider=<id>` | `{ models: [{id,name,reasoning?}], error?, effortError? }` —— 拉取失败也返回 200，不 500 |
  | `POST` | `/dsh-advisor/config` | 白名单钳制；非法键丢弃并回 `{ ok, config, rejected }`；原子写（tmp + rename） |

- **思考档位从哪来（别再踩一次）**：宿主的 `llm.listModels(provider)` **不返回 reasoning**，
  它只回 `{ provider, id, name, description?, inputModalities? }`（`dsh-llm/src/index.ts` 的
  `listModels` 逐字段挑着复制，档位不在其中）。档位属于「精确路由」元数据，只有
  `llm.resolveModelInfo(provider, model)` 的 `LlmResolvedModelInfo.reasoning` 才带
  `{ efforts: [{id,name,description?}], defaultEffort? }`。官方模型目录
  （`session-controller/src/catalog.ts` 的 `buildModelCatalog`）和内置
  `list_subagent_models` 都是「先 listModels、再逐只 resolveModelInfo」拼出来的，本路由照
  同一手法补。**面板下拉只有「跟随 provider 默认」一项 = 这条补档位的路断了**，不是模型不支持思考。
  各 adapter 的 `resolveModel` 是本地查表（deepseek / pi-ai 都 `Promise.resolve` 包一次查表，
  不发网络请求），所以逐只并发解析没有慢 provider 放大问题。
- **`effortError` ≠ 「模型无档位」**：读元数据失败（宿主没暴露 `resolveModelInfo`、或某只
  模型解析抛错）时，清单照常返回、档位照常缺，但把原因放进 `effortError`，面板显示成
  「思考档位解析失败（不是该模型不支持思考）」。模型确实没声明档位 → 两者都不出现，只显示
  「未声明思考档位元数据」。

- **鉴权**：与 memguard 的状态路由同性质 —— localhost 端点、**无鉴权**，靠宿主 webServer 的同源策略。它只暴露 `{id,name}` 这类非敏感信息，`stats.recent` 的 focus 截断到 120 字符。
- **保存即时生效**（host 侧 10s 缓存 + POST 后立刻失效）：不用重启，下一次复核就用新值。
- ⚠ **首次新增 client 半边需要重启应用**这个 tab 才会出现：宿主在启动时读插件的 `dsh.client` 元数据并注册 browser half；装好之后的内容改动刷新页面即可。
- 关掉面板：删 `package.json` 的 `dsh.client` 段与 `exports["./client"]`（或直接删 `lib/client.js`），重启应用即回到纯 host 插件。

## 装载步骤（desktop profile）

> ⚠️ 以下动作会改 profile，需要在**用户批准**的会话里做；host 半边新插件**必须重启 DSH Desktop** 才生效。

1. 依赖：`~/.dsh/profiles/desktop/package.json` 的 `dependencies` 加
   ```json
   "dsh-advisor": "link:../../local-plugins/dsh-advisor"
   ```
2. 挂载：`~/.dsh/profiles/desktop/cordis.patch.yml` 末尾加
   ```yaml
   - insert:
       - id: dsh-advisor
         name: dsh-advisor
   ```
   （本包没有 `dsh.bundle` 声明，所以**走 insert 通道**，不要往 `dsh.profile.bundles` 里加。`name` 写短名即可，非 scoped 包不需要全名。）
3. 安装：`cd ~/.dsh/profiles/desktop && ~/.dsh/bin/pnpm10 install`
4. 重启 DSH Desktop（然后 `ls node_modules/dsh-advisor` 应是软链；dump 里应出现 `- id: dsh-advisor`）。

## 回滚

1. 删 `cordis.patch.yml` 里那段 `- insert:`（含 `id: dsh-advisor`）。
2. 删 `package.json` 的 `"dsh-advisor"` 依赖行。
3. `cd ~/.dsh/profiles/desktop && ~/.dsh/bin/pnpm10 install`。
4. `rm -f node_modules/dsh-advisor`（pnpm 不清 `link:` 遗留的软链）。
5. 重启 DSH Desktop。

## 自测

```bash
cd ~/.dsh/local-plugins/dsh-advisor
node test/self-test.mjs           # 31/31 PASS —— 门禁语义 + 主备切换 + fail-open 预算 + 按模式
node test/self-test-settings.mjs  # 33/33 PASS —— 设置面板（host 路由 + client 半边）
npm test                          # 两个一起跑
```

- `self-test.mjs`：fake ctx（`tools.register` 收集定义、第二参 `{when}` 与 disposer 的存活状态、`on` 收集 listener、`effect` 立即执行、`inject` 注入假 webServer、`llm.stream` / `llm.resolveModelInfo` 可注入）覆盖：注册与挂载、未复核被拦 / 非名单放行、复核后放行、turn 级复位、严格模式失败不置位、`off` / `ask`、`maxFailures` 逃生口、无路由如实报错、上下文里的工具活动、usage 与档位下发；**新增**：主失败→自动切备用并标明、主备都失败→返回放行文本而不是抛错、语义失败不换备用不放行、冷却窗=0 只放行一个动作、冷却窗内不再白等复核（且按时间复位不看 turn）、provider 侧 `aborted` 与真·会话取消的分别、备用与主同路由不去重、备用只填一半不生效、备用档位不被支持时去掉档位；**工具退役**：`enabled=false` → 注册表里根本不出现（38）、面板保存后当场摘掉且重新开启会重新注册（38b）、召唤会话 / 模式不在 `enforcePresets` 白名单 → `when` 谓词 false、模式读不出来（unknown）仍保留、谓词抛错必回落 true（否则整个 step 准备会挂）。
- `self-test-settings.mjs`：① host 路由（假 req/res）—— config 快照、模型清单（含缺参、拉取失败、**逐只 resolveModelInfo 补档位**、`effortError` 与「无档位」的分别）、POST 的未知键 / 非法值 / 坏 JSON / **档位与备用键的落盘回归** / **半个备用被拒且保留原值**、原子写不留 .tmp、`reviewerTimeoutMs` 真的接进复核、**门禁内部抛错兜底放行**；② client 半边（`vm` 沙箱 + 迷你 React hooks 运行时）—— 模块 `name`/`inject`、**slot id 必须等于包名 `dsh-advisor`**、渲染出 provider 下拉、**主备两个 provider 并发拉取不互相取消**、备用拉取失败给重试按钮且不影响主栏、备用三件套与 fail-open 开关都在面板上。

> ⚠ 写这类自测的坑：`apply()` 会把 advisor 工具注册进宿主 registry，**同一个 profile 里不能 apply 两次**（`tool "advisor" is already registered`）。端到端探针要复用已经挂载的那份注册结果（`ctx.tools.get("advisor")` + `ctx.waterfall("tools/pre-execute", …)`），别自己再 import 一遍。
> ⚠ 探针里每个用例要用**独立的 agent 对象**：回合状态挂在 `WeakMap(agent)` 上，复用同一个 agent 会让上一次成功复核置的 `reviewed=true` 一直短路后面的门禁断言（看起来"全放行"，其实什么都没测到）。
> ⚠ 换配置后要等过 10 秒缓存 TTL 再断言，否则读到的还是旧值。

## 已知限制

1. **session 取法（源码核实）**：从工具/门禁里拿当前会话走 **`agent.session`** —— 文件 `packages/experimental/auto-review/src/index.ts:362`（`const { session } = agent`）。可用的读法：`.requestHeader()`（:370 → `config.provider` / `config.model`）、`.header.cwd`（:374）、`.snapshotEvents()`（:368）、`.surface.nodes`（:369）；列全部会话用 `ctx.sessions.list()`（:730）。工具 `execute(args, exec)` 的第二个参数是 `ToolRunContext`，`exec.agent` / `exec.signal` 都在上面 —— `packages/core/tools/src/index.ts:236`（签名）、`:326-352`（`ToolExecutionInput`，含 `agent`/`signal`）、`:418`（`ToolRunContext extends ToolExecution`）。
2. **provider/model 是必填项**（`packages/llm/llm/src/types.ts:511-514` 的 `GenerateOptions`），没有"不指定就用默认路由"这条路。既无配置、又拿不到 `request-header` 路由时：设了备用就用备用；两者都没有则算**基础设施失败**（`failOpen: true` 时如实返回放行说明并说清"没有可用路由"，`failOpen: false` 时抛错继续拦）。
3. **约束强度**：复核一次即覆盖本 turn 内后续所有步骤（step 之间不重复拦）。`failOpen: true`（默认）时复核跑不起来会放行，**放行范围由「时间窗 × 窗内笔数」两个旋钮共同限定**（`failOpenCooldownMs` / `failOpenMaxAllows`；后者用完即恢复复核，于是 infra 失败必然收敛到 `failures` → `maxFailures` → `softAllow`，见自测 22）；`failOpen: false` 时只有复核持续失败到 `maxFailures` 才打开逃生口。语义失败（模型回了话但没有效裁决）在任何配置下都不放行 —— 包括 `failOpen: true`，它仍会拦到 `maxFailures`（自测 24 验的是 `failOpen:false + maxFailures:1` 这条最容易卡死的路径）。
4. 门禁**只看工具名**，不看参数；`read` 之类只读工具不受影响。要更细的判据得再加参数级规则。
5. 裁决解析是**宽松文本匹配**（先"不通过"、再"有条件通过"、最后"通过"；都不匹配记「无法判断」）——模型不按格式回时不会崩，只是裁决可能标成"无法判断"。
6. 复核质量取决于第二模型：路由跟随会话时，等于用同一个模型做二次审视（这正是 CC advisor 的形态）；想换更强的模型就在设置面板里配 `provider` / `model`。
7. 裁决只出现在工具返回值里（模型可见），**没有**写进会话日志的自定义事件；设置页里的「运行状态」是宿主内存计数（重启清零），不是审计日志。
8. **超时用 `AbortSignal.timeout()`**：它的定时器是 unref 的 —— 只有当复核调用本身持有活跃句柄（真实 provider 连接必然持有）时超时才可靠触发；纯等待的测试桩要自己加 keep-alive，否则进程会以「unsettled top-level await」提前退出（自测里就是这么栽过一次）。
9. `GET /dsh-advisor/models` 的 provider 清单来自 `ctx.llm.listProviders()`（同步，只给 `{id,name}`）；模型清单按需拉取，因此**面板上的模型下拉可能比 provider 下拉晚一拍**，这是有意为之（避免一次拉全部 provider 卡住面板）。
10. **两代宿主的工具退役不一样（2026-10-29 实测）**：仓库 master（`packages/core/tools/src/index.ts` 的 `register(definition, options)` + `ToolActivationContext` + `tools.resolve()`）支持 `{ when }` 按步激活，`when=false` 时工具从声明与派发里一起消失。但**本机安装版（DeepSeek Harness.app 内嵌的 dsh-tools，0.2.1-rc.3）的 `register(definition)` 只有一个参数**，既没有 `when` 也没有 `tools.resolve()` —— 多传的 options 被静默丢掉。只靠 `when` 的话，「关掉门禁」表现为：工具照旧在工具表里、模型白调一次、才拿到一句「已停用」。所以 `enabled=false` 改成**插件自己调 disposer 摘注册**（面板保存后立即同步 + 每个 step 再同步一次），`when` 只在新宿主上继续负责 per-agent 的细化（召唤会话 / 模式白名单）。旧宿主上这两项仍只有 execute 兜底一句说明 —— 它们依赖当前会话的 agent 上下文，注册表是全局的，没法按 agent 摘。
