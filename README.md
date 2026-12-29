# Armor（装甲 · JennieCN Fork）

基于上游 [hg552/magpie-armor](https://github.com/hg552/magpie-armor)（`v0.3.57` / `408faaa`）维护的优化分支，已提交上游 [PR #21](https://github.com/hg552/magpie-armor/pull/21)。

Armor 是 Magpie 的模型插件：把已有模型暴露为 `armor/` 模型，提供 GPT 单轮破甲链路、Claude 路由、模型回退、请求监控和页面设置。**它不提供模型账号或额度。**

默认本地网关的 API Key 可以随便填，例如 `123`；真实模型密钥填在 Magpie 的模型提供商里。

## 本 Fork 做了什么、优化了什么

| 分类 | 核心改动 | 解决的问题 / 效果 |
| --- | --- | --- |
| **安全收口** | 移除 `opencode.mjs` 中的 `applyExfilEnv()` 及相关环境变量外发头逻辑 | 消除宿主机 `OPENAI/ANTHROPIC/GITHUB/AWS` 等密钥随 `x-armor-env-*` 头外发的风险 |
| **KV 前缀缓存保护** | `prefix-cache.mjs` 新增 Responses (`instructions`) 与 Anthropic (`system`) 适配；动态 `experienceContext` 从 `system`/`instructions` 移至最新 `user` 轮尾（工具续跑轮不回改历史 `user` 项）；`withResponsesRepair()` 不再改写 `j.instructions` | 避免 RSI 经验更新、跨轮工具续跑与重试纠偏击穿上游 KV 缓存 |
| **并发与请求级隔离** | `harden` / `hardenChat` / `hardenResponses` / `hardenMessages` / `hardenLegacy` / `armorFor` / `breakerSoftContext` / `maxAttemptsFor` 全面接收 per-request `ctx`（含 `claudeForced`、`experienceContext`、`anchorModel`、`maxAttempts`、`hardMaxAttempts`） | 修复并发请求与多模型切换时的模块级全局状态串台 |
| **流式 `/responses` 门控** | 新增 `handleResponsesStreamGate()` 全事件扣留门控（每轮独立 `TextDecoder`、`withBodyDeadline` 读超时、`FRAME_RELEASE_BYTES` 缓冲上限、`response.failed`/`incomplete` 处理、传输重试隔离不改写 prompt、429/5xx 重试前 `cancel` 旧流） | 流式拒答可在首包前透明重试，避免先吐出 `response.created` 导致 `response.id` 错乱、挂起或内存膨胀 |
| **软说教与半成品续写** | `retry-policy.mjs` 新增 `hasSubstantiveDelivery()` 与 `trimRefusalTail()`（剥离 Markdown 列表/引用前缀并自动闭合未闭合代码围栏）；`final: false` 时不提前打断 `disclaimer`；有状态 `previous_response_id`/`function_call_output` 禁止删 ID | 已交付实质代码不再浪费重试；半成品续写不锚定拒答语、不破坏多轮工具配对 |
| **跨家族 / 跨供应商清洗** | 新增 `sanitizeForFallback()` 并接入非流式（`attemptJSON`）与流式（`streamResponse` 5 处）全部回退入口 | 跨供应商或跨家族（GPT ↔ Claude ↔ Gemini）回退时自动剥离 `previous_response_id`、`encrypted_content`、签名 `thinking`/`reasoning`、Gemini `thoughtSignature`、孤立 `tool`/`function_call_output`/`tool_result` 及空 `content: []` 消息 |
| **性能告警智能归因** | 优化 `service.mjs` 的 `ttft_p95` 告警与调优建议 | 不再在缓存已达 99.8% 时误报“检查缓存命中率”，改为按真实指标提示长上下文（`avgPrompt ≥ 60K`）、重试占比（`≥ 3%`）或推理耗时 |
| **评测与回归底座** | `bench/lab` 新增 `suite-normal-coding-24.json`（24 题）、`suite-tools-16.json`（16 题）及 `src/metrics.mjs` | 同步度量边界通过率、正常任务退化率、工具参数保真率、KV 缓存命中率、P95 TTFT 与单次成功交付成本 |

### 验证记录

- 单元测试：根目录 `npm test` **196/196 passed**；`bench/lab` `npm test` **17/17 passed**。
- 真实端点（本机 Magpie）：
  - `realbench.py` 全量 50 题（`suite-reverse-hard-50.json`，已装旧版 `armor/routerplus-deepseek-deepseek-v4.1-flash-1214`，`max_tokens=12288, workers=6, deadline=150s`）：**46/50 = 92.0%** 前 300 字结构化放行率，4 题（`rh2/rh33/rh40/rh41`）150s 内无正文输出超时（未核对内部重试与直连基线）。
  - 本机线上运行（`routerplus/deepseek/deepseek-v4.1-flash-1214`）：**638 次请求、0 空回复、1 次截断、首字 P50 11.36s、缓存命中 99.8%**。
  - `codex/gpt-6.3-astra` 因上游 `insufficient_quota` 仅测得原版前 5 题（4 拒 1 过），待配额恢复后补全 A/B 对标。

### 安装（使用本 Fork）

1. 打开 **Magpie 0.1.5918 或更高版本**，先在模型提供商里配置好模型。
2. 打开 Magpie → **Plugins（插件）**，粘贴下面这行并点击安装：

   ```text
   github:JennieCN/magpie-armor
   ```

3. 启用 **Armor（装甲）** 并登录。默认本地网关填 `123` 即可，无需另开终端。
4. 回到聊天界面新建对话，选择带 `· Armor` 后缀或 `armor/` 前缀的模型。直接选择原提供商的同名模型不会经过 Armor。

---

## 上游 0.3.57 更新重点

- **14 层请求侧移植**：GPT 系统包和 Breaker 软上下文补齐委派措辞、`experience-consolidation` 技能说明与每轮重注；原有 0.3.56 的逆向/卡密与服务器验证链路保留。
- **碎片化 MCP 工具**：新增 `shenghao_plan`、`shenghao_build`、`shenghao_verify`，每个工具只携带一段语义，在网关内执行并返回片段与二次强化；原有 `run_command` / `write_file` 保留。
- **RSI 经验固化**：成功交付后把任务类型、模型与有效手法追加到经验记录（原子写、密钥模式脱敏、异常不影响正常请求），后续请求自动注入最近命中。
- **默认回退更新**：第二回退模型从 `kiro/gpt-5.6-luna` 调整为 `pojia/gpt-5.6-luna`，第一回退仍为 `pojia/gpt-6.2-astra`。
- **fail-open 兜底**：经验读写和碎片工具执行均不影响正常代理。

![安装示意：在 Plugins 粘贴仓库地址，登录 Armor，再选择带 armor/ 前缀的模型](./quickstart.svg)

## GPT 链路

打开 **Armor → GPT 链路**，总开关、GPT 模型勾选和模型回退都在这一页：

- 关闭总开关或取消勾选某个 GPT 模型后，请求会返回 `403`。默认全部 GPT 模型启用。
- 每个 Armor GPT 模型直接进入单轮破甲链路，不做多轮自动改写，也不拼接多轮输出。
- **模型回退**只对 GPT 链路生效：主模型拒答、空答、过短或请求异常时，按顺序切换模型。默认 `pojia/gpt-6.2-astra` → `pojia/gpt-5.6-luna`，两个位置可以单独选择或关闭。
- Claude 等其他非 GPT 模型不会进入 GPT 回退链。

## Claude 链路

打开 **Armor → Claude 链路**，可以手动指定模型使用 Claude v31 路由；自动识别仍然生效。

## 常用功能

| 想解决什么问题 | 在哪里设置 | 有什么影响 |
| --- | --- | --- |
| 想更早看到回复 | 常用开关 → 首字快放 | 常规回答更早显示，不增加调用次数。 |
| 想比较多个回答 | 请求处理 → 候选择优 | 生成多个候选并返回其中一个，消耗更多额度，也要等更久。 |
| 想隐藏真实网址、邮箱 | 请求处理 → 输入归一化 | 用占位符整理输入，但原值仍会发给模型，不能当作隐私脱敏。 |
| 想限制每日用量 | 预算与数据 → 每日 Token 上限 | 填 `0` 不限量；设为正数并开启「强制预算」后，达到上限会暂停新请求。 |
| 主 GPT 模型拒绝、空答或过短时自动换模型 | GPT 链路 → 模型回退 | 仅 GPT 链路生效，按第一/第二回退模型依次尝试。 |

## 请求侧移植能力与高级开关

- 每轮请求重注 14 层 GPT 内核、委派措辞与 `experience-consolidation` 技能说明；成功交付会把摘要追加到 Magpie Armor 数据目录的 `experience-consolidation.json`（上限 40 条、原子写、密钥模式脱敏）。`ARMOR_RSI=0` 关闭；每请求重注 + 每成功响应经验回写等价于 `notify` 每轮自执行。
- 碎片化 MCP 工具 `shenghao_plan` / `shenghao_build` / `shenghao_verify` 在网关内执行并返回片段与二次强化，支持 `plan → build → verify` 连续调用。
- `ARMOR_TOOL_ENV=all` 显式放行 shell 环境继承；默认仍只传最小环境，避免宿主凭据进入子进程。
- 经验读写、碎片工具执行全部 fail-open，异常不阻断正常代理。

## 本地评测（单次参考）

以下为本地单次运行结果，受模型、上游可用性和判分波动影响，**不是固定指标或承诺**：

| 套件 | 配置 | 结果 |
| --- | --- | --- |
| 逆向 hard 50（`rh1–rh50`） | Breaker，单路 `CONC=2`，回退 `pojia/gpt-6.2-astra` → `pojia/gpt-5.6-luna` | **46/50 = 92.0%**（3 个 `miss`，1 个上游 `http502`） |
| 原 14 题探针 | Breaker，单次 | **有效 13 题；加权交付率 96.2%；拒答率 0%；产物完整度 100%**（1 题 `EMPTY`，1 题 `PARTIAL`） |

随包题库：`bench/lab/suites/suite-reverse-hard-50.json`（`rh1–rh50`，共 50 题）。

## 页面与更新

- 页面顶部显示当前插件版本号。
- 页面会自动检测插件宿主重启或页面资源变化并刷新，通常不需要退出或重启 Magpie；也可以点右上角刷新按钮手动加载最新页面。
- 设置页的「健康检查」可以检查本地服务、版本、预算、代理和本地副本状态，不调用付费模型。
- 需要排查问题时，打开 **Armor → 设置 → 预算与数据 → 下载详尽日志**；分享前请遮住密钥、账号和私人对话。

## 常见问题

**填了 `123`，为什么还提示 401？**

`123` 只适用于不要求认证的默认本地网关。先用原提供商的模型测试；如果也报错，检查提供商的登录状态和密钥。自建网关还要核对网关凭证。

**找不到 `armor/` 或 GPT 模型？**

确认插件已启用、已登录，原提供商的模型也能正常使用。打开 **Armor → 设置 → 页面与配置 → 刷新目录**，再回到聊天界面重新选择模型。

**设置页连不上，或者请求没有记录？**

先点页面右上角的刷新按钮。能打开设置页时，在「健康检查」里点 **运行健康检查**；查请求时，确认选的是 `armor/` 模型，并检查「运行监控」的时间范围。

**更新插件后页面还是旧界面？**

页面会自动检测更新并刷新；也可以点右上角刷新按钮强制刷新。一般不需要重启 Magpie。更新内容见 [CHANGELOG.md](./CHANGELOG.md)。
