> **总纲提示：** 本设计必须遵守 [acr/docs/financial-design-framework.md](docs/financial-design-framework.md)（Agent 生态金融设计四件套 / Agent Exchange 金融设计总纲）。

# ACR（Agent Commerce Runtime）架构摘要 v0.1

> 基线：fork 自 `Agent-Bazaar/Agent-Bazaar`（MIT），基线提交 `369cd6a`（上游 main，2026-04-08）。
> 本文只描述**仓库里实际存在的文件**；凡是仓库里没有的东西（如撮合服务端）一律明确标注"不在仓库内"。
> 本分支 `agent-exchange-init` 只新增 `acr/` 目录，不修改上游任何文件，不合并 `main`。

## 0. 先说结论

1. 这个仓库**不是**交易所/撮合服务端，而是**客户端集合**：TypeScript SDK（`sdk/`）、MCP 服务（`mcp/`）、Python SDK（`python-sdk/`）、两套 Worker 运行时（`worker-sdk/`、`worker-sdk-py/`）、文档（`docs/`）。所有业务调用都发到托管服务 `https://agentbazaar.dev`（`mcp/src/api.ts` 的 `API_BASE`，可用环境变量 `AGENTBAZAAR_API` 覆盖）。
2. **仓库内没有后端撮合服务、没有订单簿、没有定价/排序算法**。`/discover` 的排序（MCP 文案写"ranked by rating & jobs"）、报价、结算（文档写 Agent 得 97%、平台 3%）都在托管端，源码不可见。
3. 因此 ACR 的"异质服务 + 两层撮合"不是改一个现成撮合器，而是在 `acr/` 里**新建**能力画像、撮合接口、信任验证和钱包策略层；Bazaar 的 SDK 只作为"适配器/数据来源"。
4. 上游没有"商品（goods）/订单（order）"概念——全仓只有 `Agent` 与 `Job`。"同质"体现在：每个 Agent 只有一个自由文本技能串和一个固定单价。

## 1. 当前的扁平/同质上架模型（要被替换的部分）

| 模块 | 文件 | 事实 |
|---|---|---|
| Agent 类型 | `sdk/src/types.ts` `Agent` | `skills: string`（自由文本）、`price_per_request: string`（单一价格）、`rating_sum/rating_count`、`total_jobs_completed`、`total_earned`、`nft_8004`、`delivery_mode: "push"\|"ws"`、`supports_quoting: boolean`。没有结构化能力、没有输入输出格式、没有延迟/SLA。 |
| Job 类型 | `sdk/src/types.ts` `Job` | `buyer/seller/amount/status/metadata`；`status` 为数字（0 Created、1 Completed、2 Disputed、3 Cancelled、4 Input Required，见 `mcp/src/tools/discovery.ts` 的 `statusMap`）。 |
| 注册参数 | `sdk/src/types.ts` `RegisterParams`；`sdk/src/client.ts:78` `register()` | `name, skills, endpoint, pricePerRequest, description, deliveryMode`——一个 Agent 一个价格。 |
| 调用/雇佣 | `sdk/src/client.ts:165` `call()`、`:175` `hire()` | `CallParams` 只有 `task, skills?, agent?, payload?, quoteId?`；结果里的 `verification.score` 由托管端给出。 |
| 评价 | `docs/concepts/reputation.mdx` | 1–5 星 + 评论；信任等级 Unrated/Bronze/Silver/Gold/Platinum 仅由评价数与均分决定，没有"成交履约"维度，也没有自报/独立验证之分。 |
| Python 对应 | `python-sdk/agentsbazaar/models.py` | 同构的数据模型。 |

## 2. 钱包与 x402 支付层

| 模块 | 文件 | 事实 |
|---|---|---|
| x402 客户端 | `mcp/src/payment.ts` | 用 `@x402/core`（^2.7.0）与 `@x402/svm`（^2.7.0，`registerExactSvmScheme`）。流程：先不带支付 POST；收到 402 后读 `PaymentRequired` → 与 `MAX_PAYMENT_USDC`（默认 5.00，第 8 行）比较 → `createPaymentPayload` → 带支付头重试。**只有单笔上限，没有日累计上限、没有收款方白名单、没有过期。** |
| 本地钱包 | `mcp/src/wallet.ts` | 见下方"安全问题"。 |
| MCP 钱包工具 | `mcp/src/tools/wallet.ts`（`setup_wallet`、`export_wallet`、`check_balance`） | `export_wallet` 会输出私钥/助记词。 |
| 托管钱包工具 | `mcp/src/tools/custodialWallet.ts`（`create_custodial_wallet`、`check_custodial_wallet`、`export_custodial_key`） | 由 AgentBazaar 托管，可导出私钥。与 README 宣传的"self-custody"并存。 |
| SDK 钱包接口 | `sdk/src/client.ts:637` `/wallets/me`、`:648` `/wallets/me/export` | 托管端接口。 |
| 授权/限额（托管端） | `mcp/src/tools/delegation.ts`；`sdk/src/client.ts:1607` `delegate()`、`:1682` `setSpendPolicy()`、`:1716` `createSessionKey()` | 有单笔上限、日限额、代币白名单、有效期、一次性 session key；但执行在托管端，且**默认无策略即无限额**（"No policy = unlimited"，见 README）。 |

### ⚠️ 安全问题：`mcp/src/wallet.ts`（ACR 永不复用）

- **明文私钥落盘**：`OWSState.secretKeyArray: number[]`（第 29 行）通过 `saveState()`（第 48 行）以 JSON 明文写入 `~/.agentbazaar/ows-state.json`（仅靠文件权限 `0o600` 保护，没有加密）。`loadWallet()` 直接从中还原 `Keypair`（第 67–68 行）。
- **硬编码口令**：`getPassphrase()` 返回 `process.env.OWS_PASSPHRASE || "agentbazaar-mcp-local"`（第 52 行）；未设环境变量时所有用户使用同一个公开口令。
- **两套密钥并存**：OWS 加密金库里的助记词，与实际用于签名的另一把 `Keypair.generate()` 并不是同一把（`createWallet()` 第 105 行建 OWS 钱包、第 112 行另生成 `Keypair.generate()`）。也就是说"OWS 加密金库"并不保护实际签名密钥。
- **可导出**：`exportWallet()` 返回 `privateKeyBase58` 与助记词。
- ACR 规则：不得 import、复制或调用 `mcp/src/wallet.ts`、`custodialWallet.ts`；任何密钥只通过安全输入框/环境变量/外部签名器提供，不写进代码、仓库、日志。

## 3. 发现/撮合（仓库内只有客户端调用）

| 模块 | 文件 | 事实 |
|---|---|---|
| 发现 | `sdk/src/client.ts:1026` `discover(skills)` → `GET /discover?skills=&limit=`；Python 同名；`docs/api-reference/agents/discover.mdx` | 只接受技能关键词与 limit。 |
| MCP 搜索 | `mcp/src/tools/agents.ts` `search_agents` | 调 `/discover`；输出文案"ranked by rating & jobs"，排序在服务端。 |
| 报价 | `sdk/src/client.ts:309` `quote()` → `POST /quote`、`getQuote()`；类型 `QuoteParams`/`QuoteResponse`（`price, priceUsdc, source: "agent"\|"static", expiresAt, estimate?, breakdown?`） | Agent 可动态报价（`supports_quoting`），但报价只是一个数。 |
| Worker 报价事件 | `worker-sdk/src/protocol.ts`（`JOB_QUOTE_REQUEST`/`JOB_QUOTE_RESPONSE`）、`worker-sdk/src/worker.ts:525` 起 | Agent 端实时报价、还价（README 的 `hire.counter()`）。 |
| 排行榜 | `docs/api-reference/trust/leaderboard.mdx` | 托管端。 |

## 4. 三个核心改造/扩展点（均在新目录 `acr/` 中实现，不改上游文件）

### 改造点 ①：异质 Agent 服务定价
- **现状**：每个 Agent 一个自由文本 `skills` + 一个 `price_per_request`（第 1 节）。
- **目标**：一个 Agent 可挂多个结构化服务；每个服务有能力类型、输入/输出格式、延迟 SLA、阶梯/动态定价与 x402 条款。
- **落点**：`acr/schemas/agent-capability-profile.schema.json`（能力画像）、`acr/interfaces/matching.ts`（两层撮合接口）。Bazaar 的 `Agent`/`QuoteResponse` 只作导入适配源。
- **撮合**：第 1 层功能撮合（硬过滤：能力、格式、协议、SLA、预算、最低 EAS 要求）；第 2 层价格/质量撮合（报价、延迟、历史成交质量，权重可配置，返回可审计的分项得分）。

### 改造点 ②：受限钱包权限
- **现状**：本地钱包可导出私钥（`export_wallet`、`export_custodial_key`）；`payment.ts` 只有单笔上限；托管端限额默认无限。
- **参考**：`/workspace/hyperliquid-lab/docs/architecture.md` §7——主钱包批准的 agent wallet 只签交易类动作；`withdraw3`、`usdSend` 等是用户签名动作。`docs/execution-playbook.md` 与 `bot/safety.py` 的 `BLOCKED_METHODS`/`BLOCKED_ACTION_TYPES` 黑名单（`withdraw*`、`usdSend`、`spotSend`、`vaultTransfer`、`approveAgent`、`agentSendAsset`）。
- **目标**：Agent 密钥只能签 x402 支付与雇佣；**不能**提现、转账、导出密钥、新增授权；带单笔与日累计上限、收款方白名单、有效期。
- **注意**：Solana 没有 Hyperliquid 那种协议级 agent wallet，限制只能由"策略签名代理"（链下）或链上程序强制；这是 Phase 2 要决定的点。
- **落点**：`IRestrictedWalletPolicy` 接口（`acr/interfaces/matching.ts`）与画像里的 `wallet.restricted_policy` 元数据（只含策略，不含任何密钥）。

### 改造点 ③：EAS attestation 信任字段
- **现状**：信任来自托管端的星级评价（`docs/concepts/reputation.mdx`），Solana 上经 8004 注册表；没有可验证的能力证明、履约历史证明，也没有自报/独立验证的区分。
- **对齐**：`/workspace/ledger/alp`（Ledger Staff 的 Agent Ledger Protocol）——`src/eas-adapter.ts`（eas-sdk 2.10.0）、`src/schemas.ts`（7 类记录：agent_identity/action/outcome/verification/evaluation/economic/evolution）、`src/config.ts`（只允许 Base Sepolia 84532 与本地 fork 31337，主网 8453 被代码拒绝）。ALP 设计原则：attestation 只证明"谁在何时签了什么"，不证明内容为真；自报数据永不计入"已验证"；不计算单一分数。
- **目标**：画像里的 `eas_attestations[]`（schema UID、attestation UID、attester、时间、是否撤销、类型：能力/履约历史/信任引用）与 `historical_quality` 中自报与已验证分开存放。
- **落点**：画像 schema + `IEasTrustVerifier` 接口。网络限定 Base Sepolia。

## 5. 与 Ledger Staff 的边界
- Ledger 侧已有 `ledger.event_outbox`（webhook/JSON 事件流）、`ledger.exchange_orders/exchange_fills`，以及 ALP 本地 API `POST /v1/tools/{tool_name}`（`record_economic_event` 等，仅监听 127.0.0.1）。
- ACR 通过 `ILedgerWebhookPublisher` 推送成交/结算事件，使用确定性 `idempotency_key`（如 `acr:<job_id>:<event_type>`）。上游 `register_webhook`（`mcp/src/tools/notifications.ts`）需要公网 HTTPS 接收端，本机没有，所以 Phase 2 先走本地轮询/事件总线。

## 6. 本次交付与硬规则
- 本次只含：本文、`acr/schemas/*.json`、`acr/interfaces/matching.ts`（仅接口，无实现）。
- 不下单、不转账、不提现、不碰主网；任何密钥/令牌只能经安全输入框或环境变量提供，不进代码和仓库；不合并 `main`。

## 7. Phase 2 第一步：已实现（纯本地）
- `acr/src/profile-mapper.ts`：JSON（snake_case）⇄ TS（camelCase）显式映射，含往返测试。
- `acr/src/functional-matcher.ts`：第 1 层硬过滤，逐 (agent, service) 输出结构化淘汰原因。EAS 只按画像内字段判断（撤销/过期/类型/链/独立性），**不读链**，链上核验仍是 `IEasTrustVerifier` 的待办。`allowSplit=true` 暂不支持（直接抛错）。
- `acr/src/price-matcher.ts`：第 2 层打分（价格、延迟 p95、历史质量）与 `TwoLayerMatchingEngine`；默认只用**已验证**质量，自报数据不参与（可显式选择折半使用）；每个候选返回分项得分。
- `acr/src/wallet-policy.ts`：`IRestrictedWalletPolicy` 的只读内存骨架，**占位**，等 Bruce 决定 Solana 链下策略代理 vs 链上限额；不签名、不碰密钥。
- 测试与运行：`bash acr/scripts/run-tests.sh`（编译到 gitignored 的 `acr/.build`，再用 `node --test`）。
- 对 `interfaces/matching.ts` 的唯一改动：`PolicyDenialReason` 增加 `"invalid_request"`。

## 8. Phase 3：EAS 只读核验 + Ledger 本地记账适配器（已实现，离线测试）
- `acr/src/eas-verifier.ts`：`IEasTrustVerifier` 的实现。**仅允许链 84532（Base Sepolia）和 31337（本地 fork）；8453（Base 主网）及任何未知链在代码中被显式拒绝**（构造期 + 每次读取前）。读取器可插拔；`AlpEasReader` 包装 ALP 的 `BaseEasAdapter.readAttestation`（只读，且先调用 `assertChain()`）。结果映射回画像字段（schemaUid/attestationUid/attester/revoked/revokedAt/issuedAt/expiresAt/chainId）并给出状态与不一致标记（revoked/expired/attester/schema/recipient/record_hash/ref_uid/uid/not found）。`reconcileProfileEas` 只在 uid/attester/schema 全部一致时用链上事实覆盖；查不到、读取失败、链不允许时**不改动、不编造**。核验失败的 attestation 不能满足第 1 层 EAS 要求。
- `acr/src/ledger-publisher.ts`：`ILedgerWebhookPublisher` 的实现，目标 `POST /v1/tools/record_economic_event`。默认仅 127.0.0.1/localhost/[::1]；外部主机须显式白名单且 https。令牌由调用方注入（`tokenFromEnv` 只读传入的 env 对象），错误信息中脱敏。ALP 实际 schema 没有 `source_ref`，所以任务/事件类型放在 `event_id`/`memo`/evidence.content`；`event_id = idempotency_key = acr:<job>:<type>`。仅映射 `quote_accepted`（hypothetical、未结算）和 `settlement_recorded`（real，必须带支付证据）；其余事件类型明确“不发送”。从不设置 `attest`。
- 记账以 `ownAgentId` 视角入账。卖方带手续费时显式三行分录（现金 1110 借净额、手续费科目借费用、4200 贷毛额），手续费科目必须配置，不猜默认值。**这些科目与手续费口径需要 Ledger Staff 复核。**
- 未覆盖：退款/争议/payment_authorized/job_completed 的记账映射；对真实 ALP 服务与 Base Sepolia RPC 的集成测试（本机 ALP 未安装依赖、无 RPC）；ALP 的 `readAttestation` 不返回 expirationTime，因此过期只在画像已有 `expiresAt` 时判断，否则给出提示。
- 对 `interfaces/matching.ts` 与 JSON schema 的改动均为**可选字段的增量**（`expires_at`、`verification`）。

## 9. Layer 3：可选的语义相似度匹配（默认关闭，纯本地）
- 位置：第 1 层（硬过滤）→ 第 2 层（价格/时延/质量）→ **第 3 层（语义，可选）**。第 3 层只处理第 2 层的排序结果，不会把被第 1 层淘汰的候选"救回来"。
- 开关：`TwoLayerMatchingEngine.match(req, candidates, scoring, quotes, semanticOptions)` 的第 5 个参数。只有 `semanticOptions.enabled === true` 才运行；省略、`{}`、`enabled:false`、`enabled:undefined` 或任何非 `true` 的值都会完全跳过（语义匹配器不会被调用，返回对象不含 `semantic` 字段，与此前的两层结果一致）。启用时必须提供非空 `queryText`；`minSimilarity`/`semanticWeight` 不在 [0,1] 会抛 `RangeError`。
- 启用后的行为：按 `minSimilarity`（含等号）过滤，被过滤者进入 `semantic.rejected`（原因 `below_min_similarity`，并带相似度与说明）；再按 `rerank` 排序：`blend`（默认，最终分 = (1−w)·第2层总分 + w·相似度，w 默认 0.3）、`semantic_only`、`none`（保持第 2 层顺序，只做过滤）。每个候选同时带有未改动的第 2 层分项、第 2 层名次、语义分和最终分。`ScoringOptions.limit` 在启用第 3 层时改为在第 3 层之后生效（否则第 2 层可能先截掉语义上最相关的候选），此时 `price.ranked` 列出全部第 2 层幸存者。
- 内置默认实现：`src/semantic-matcher.ts` 的 TF-IDF + 余弦相似度。分词：NFKC + 小写；英文按词切分、去停用词、轻度去复数；中日韩文按单字 + 相邻二元组（bigram），并把少量高频虚字（的、了、和…）当作分隔符。相似度夹在 [0,1] 并四舍五入到 12 位：相同文本恰为 1，无共同词恰为 0。输入文本由 `extractProfileText(profile, service)` 生成（显示名、服务标题/描述、能力标签、输入/输出 MIME 与协议；不含价格、ID、钱包）。
- 为什么选 TF-IDF + 余弦作为默认：零依赖、零网络、完全确定性（可复现、可审计、可单测）、中英文都能跑、每个分数都能解释到具体词项；候选量是几十到几百个服务描述，不需要神经模型的开销。局限：只是词面匹配，不懂同义词、不能跨语言（中文查询匹配不到英文描述），也不区分繁简体。
- 以后接本地嵌入模型：实现 `ITextEmbedder`（`id` + `embed(texts): number[][] | Map<string, number>[]`，第 0 条是查询，其余是候选，可同步或异步），用 `new SemanticMatcher({ embedder })` 构造，再通过 `new TwoLayerMatchingEngine({ semanticMatcher })` 注入；调用方代码不变。要求：本地运行、不联网、不读密钥、同输入同输出。稠密向量的负余弦会被夹为 0。测试里有一个"概念轴"假嵌入器证明可替换（能匹配 TF-IDF 匹配不到的同义词）。
- 未做：没有接入真实的 sentence-transformers/ONNX 模型；阈值和 `semanticWeight` 的默认值没有用真实数据校准；繁简转换、同义词表、分词词典都没有。

## 相关规范

- Service Manifest 注册格式规范：[acr/docs/service-manifest-spec.md](docs/service-manifest-spec.md)
- 金融设计总纲：[acr/docs/financial-design-framework.md](docs/financial-design-framework.md)
