> **总纲提示：** 本设计必须遵守 `acr/docs/financial-design-framework.md`（Agent 生态金融设计四件套 / Agent Exchange 金融设计总纲）。

# ACR 资本闭环（capital-loop）设计稿 v0.1

状态：**供 Bruce 评审的设计，不是实现，也不是法律意见。** 分支 `capital-loop-design`（基于 `agent-exchange-init`）。配套类型文件：`acr/interfaces/capital.ts`（只有类型，已用 strict tsc 编译）。

---

## 0. 结论先行

1. **闭环能不能搭起来：设计上能，但只有"前半段"有现成代码。** 调用 → 双分录记账 → EAS 回读验证这几步，ACR 和 ALP/Ledger Staff 里已经有真实代码（见 §2 "已有 vs 新增"）。"按 agent 聚合出可验证收入锚 → 估值 → 收益分成权 → 分配 → 再投资 → Hyperliquid 执行层"这一段**全部是新设计**，本分支只给接口和规则，没有实现。
2. **整个设计的地基是"收入锚"**：只有 `real` + 已结算 + 有证据 + EAS 验证通过 的调用才计入；自报数据、模拟/假设数据、疑似刷量数据一律单独列出、不进估值。本机上**没有任何真实收入数据**（ALP 和 ACR 都只在测试/本地 fork 上跑过），所以本文所有估值参数都是占位符，没有一个数字是"推荐值"。
3. **一个已核实的缺口（需要改代码，本次没改）**：`acr/src/ledger-publisher.ts` 买方一侧用的是 ALP 的 `payment_made`，ALP 的默认过账是 Dr 2100 / Cr 1110（`ledger/alp/src/service.ts` 的 `DEFAULT_POSTING`），**不会产生成本科目**。要做到"一笔调用 = 一条成本 + 一条收入"，买方需要改用 `task_execution_cost`（Dr 5500 / Cr 1110）。这是对 `ledger-publisher.ts` 的建议修改，留待你批准。
4. **链上证明不能"每笔调用一条"**：ALP 实测每条 attestation 约 0.65–0.82M gas（`ledger/alp/REPORT.md` 第 153、215 行），而测试网硬上限是总共 40 笔、累计 0.01 ETH（`ledger/alp/src/config.ts`，REPORT.md 第 202 行）。所以设计用 **Merkle 批量**（ALP 已有同样做法：`ledger/alp/ARCHITECTURE.md` §3.4，函数 `merkleRoot/merkleProof` 在 `ledger/alp/src/canonical.ts`），每笔调用保留自己的 proof。
5. **Hyperliquid 执行层：只做测试网。** 我核实了官方文档：API 钱包只负责签名、不持有资金；子账户和金库没有私钥，由主账户带 `vaultAddress` 签名。**但官方文档没有明说 agent 能不能签 `vaultTransfer`/`subAccountTransfer`**，而官方 Python SDK 里这两个动作用的是和下单同一套 L1 签名。所以"agent 只能交易"**不能当作协议层保证**，必须靠本地签名代理的黑名单挡住（`hyperliquid-lab/bot/safety.py` 已经这么做）。
6. **证券/监管风险是开放风险**，不在本设计里绕开（见 §9）。收益分成权在开放给外部出资人之前，需要先有法律意见。
7. **需要 Bruce 做 3 个决定**（§8）：D1 证明粒度、D2 卖什么/卖给谁/法律外壳、D3 执行层结构和限制执行位置。每个都带推荐。

---

## 1. 节点流程

```mermaid
flowchart LR
  A["1 调用<br/>ACR 撮合 + x402 结算"] --> B["2 证明<br/>ALP 经济记录 + EAS<br/>(Merkle 批量)"]
  B --> C["3 双分录记账<br/>LedgerWebhookPublisher<br/>→ ALP record_economic_event"]
  C --> D["4 每 agent 聚合<br/>收入锚 IRevenueAnchorAggregator"]
  D --> E["5 估值<br/>ICashflowValuator"]
  E --> F["6 融资<br/>IRevenueShareRegistry<br/>(经 IIssuanceGate)"]
  F --> G["7 分配<br/>IDistributionEngine"]
  G --> H["8 再投资<br/>IReinvestmentPolicy"]
  H --> I["9 执行层<br/>Hyperliquid 测试网<br/>IVaultExecutionPolicy"]
  I -. "已实现的交易盈亏<br/>只记 4300，不进收入锚" .-> C
  D -. "WashScreen 剔除刷量" .-> D
```

每个节点：输入 / 输出 / 谁负责（已有或新增）/ 信任保证 / 失败模式。

| # | 节点 | 输入 → 输出 | 状态与归属 | 信任保证（它凭什么可信） | 失败模式（出错会怎样） |
|---|---|---|---|---|---|
| 1 | 调用 | 买方请求 + 报价 → 结算成功的 `CallReceipt` | **已有**：`acr/src/matching.ts` 的 TwoLayerMatchingEngine（撮合）；结算在 x402 侧（外部）。`CallReceipt` 是**新增类型** | 结算有链上交易号（`SettlementEvidence`）；结算价与撮合报价对账（`matchedQuote`） | 结算价偏离报价 → 标记 `price_off_quote`；没有链上凭证 → 只能是 hypothetical，进不了锚 |
| 2 | 证明 | 记录哈希 → EAS 证明（单条或 Merkle 批量根 + proof） | ALP 的 EAS 适配器**已有**（`ledger/alp/src/eas-adapter.ts`）；ACR 的只读校验**已有**（`acr/src/eas-verifier.ts`，只允许 84532/31337）；批量承诺的调用方式**新增** | 证明只说明"谁签了什么"，**不说明内容为真**（ALP 免责声明）。所以它是必要条件，不是充分条件 | 未验证/被撤销/链不允许 → `excluded_attestation_unverified`；批量根未上链 → 暂为 `attestation: none`，不计入 |
| 3 | 双分录记账 | `AcrLedgerEvent` → ALP 经济事件 → `ledger.journal_*` | **已有**：`acr/src/ledger-publisher.ts`、ALP `record_economic_event`；**买方成本行需要改**（§3） | 过账不可改，更正走 `reverse_posted_entry`；幂等键唯一；每个币种借贷平衡由触发器检查（`ledger/schema_v1.sql`） | 借贷不平 → `UNBALANCED`；real 无证据 → `EVIDENCE_REQUIRED`；买方成本行缺失（现状） |
| 4 | 每 agent 聚合（收入锚） | 记录 → `RevenueAnchor` | **新增**：`IRevenueAnchorAggregator`、`IWashTradeScreen`。底层数据**已有**：`ledger.v_pnl_by_agent`、ALP `get_economic_summary`、`get_agent_profile` | 只数 verified 桶；三个桶（verified / attestedOnly / selfReported）**永不相加**；每个锚带 `inclusionRoot`，第三方可重算 | 刷量/自买自卖 → 剔除并列入 `excluded`；窗口内有未过终局延迟的调用 → 不进已关闭窗口 |
| 5 | 估值 | 若干个已关闭的锚 + 参数 → `ValuationResult` | **新增**：`ICashflowValuator`（只有框架，所有参数由人给） | 公式 id 和参数集 id 随结果一起输出，可复算 | 参数未批准 → 结果标 `indicative`；历史太短 → 警告 |
| 6 | 融资 | 条款 + 估值 → 收益分成权登记 | **新增**：`IRevenueShareRegistry`、`IIssuanceGate` | 权利是**账本里的登记债权**，不是代币；发行必须过闸门（法律意见、投资人资格） | 闸门不放行 → 状态 `blocked_by_gate`；**监管风险未解决（开放风险）** |
| 7 | 分配 | 权利 + 期间 + 锚 → `DistributionStatement` + 待记账事件 | **新增**：`IDistributionEngine`（纯计算，不动钱） | 每份声明必须引用锚 id；分配额 = 已验证净现金流 × 约定比例，有上限/准备金 | 没有 verified 现金流 → 分配额为 0，不是"垫付" |
| 8 | 再投资 | 可分配现金 + 锚 + 金库状态 → `ReinvestmentDecision` | **新增**：`IReinvestmentPolicy`（只出计划） | 凡是跨主账户边界/跨链的步骤，标 `requiresOwnerSignature`，agent 无权执行 | 回撤止损或 kill switch → `blockedBy` 列出原因 |
| 9 | 执行层（Hyperliquid 测试网） | 订单请求 → 允许/拒绝 | **已有雏形**：`hyperliquid-lab/bot/safety.py`（SafeExchange、黑白名单、额度）；**新增**接口：`IVaultExecutionPolicy`；金库/子账户地址未接入 | 白名单只含下单/撤单/改单/调杠杆；其余一律拒绝；kill switch；仅官方测试网 URL | agent 钱包被盗 → 最坏也只能在额度内下单（前提：黑名单挡住了 vaultTransfer，见 §6 未核实项） |

**闭环里的防循环规则**：执行层的交易盈亏（节点 9）记在单独的收入科目 4300，**绝不进入节点 4 的收入锚**；否则"用融资买的交易赚的钱"又拿去给融资估值，就是自我循环。同理，付款方资金来源追溯到资金池/金库的调用，标 `treasury_funded` 并从 verified 中剔除。

---

## 2. 已有 vs 新增（带真实路径）

**已有（本分支没改）**
- 撮合、画像映射、钱包策略骨架：`acr/src/matching.ts`（及同目录 mapper）、`acr/src/wallet-policy.ts`（只评估、不签名；强制执行位置仍待你决定）
- ACR → Ledger：`acr/src/ledger-publisher.ts`（只映射 `quote_accepted`→hypothetical、`settlement_recorded`→real；退款/争议/授权/完成事件**未映射**）
- EAS 只读校验：`acr/src/eas-verifier.ts`
- ALP 账本协议：`/workspace/ledger/alp`（流水线在 `ALP_SPEC.md` 写作 Ledger → Verification → Evaluation → Reputation → **Capital**，本设计填的就是"Capital"这一层）
- Ledger Staff 的库表草案：`/workspace/ledger/schema_v1.sql`（本地草案，**尚未在任何远程库执行**；`source_type`/`exchange_venue` 已含 hyperliquid）
- Hyperliquid 测试网实验：`/workspace/hyperliquid-lab`（`docs/architecture.md` §7、`docs/execution-playbook.md`、`bot/safety.py`、`bot/config.py`）

**新增（本分支只有接口/文档）**：`acr/interfaces/capital.ts` 里的 ICallRecorder、IWashTradeScreen、IRevenueAnchorAggregator、IRevenueShareRegistry、IIssuanceGate、ICashflowValuator、IDistributionEngine、IReinvestmentPolicy、IVaultExecutionPolicy 及其支撑类型。**没有任何实现，没有行为变化。**

**性能说明**：`acr/benchmark-results.md` 里的数字（例如 10,000 个 agent 时二层引擎 36.2 TPS、均值 27.617 ms；三层 14.4 TPS）只是**撮合引擎延迟**，合成数据，单次运行（且文件未提交）。**ALP/账本的写入吞吐没有测过**，不要把它当成账本能力。

---

## 3. 记账模式

**已存在的科目**（ALP 迁移 `ledger/alp/migrations/001_alp_init.sql` 约 233–241 行种子；注意它们**不在** `schema_v1.sql` 里，后者 README 的 1100/1200/4100/5200 只是示例）：

| 码 | 含义 |
|---|---|
| 1110 | agent 结算现金 |
| 1150 | 应收（agent 服务） |
| 1300 | 其他 agent 资产 |
| 2100 | 应付 agent 费用 |
| 3100 | 权益：agent 资本投入 |
| 4200 | agent 服务收入 |
| 5300 / 5400 / 5500 | API/LLM 费用 / 算力费用 / 任务执行成本 |

**拟新增的科目（PROPOSED，尚未存在，码仅为占位建议，需要 Ledger Staff 确认）**

| 码 | 含义 | 用途 |
|---|---|---|
| 1400 | 资产：Hyperliquid 金库/子账户权益（测试网） | 资金转入执行层 |
| 2300 | 负债：应付收益分成 | 计提后待付 |
| 2400 | 负债：收益分成权融资款 | **仅当法律形式按"类负债"处理**；若按"类权益"则用 3100 或新增 3200，见 D2 |
| 4300 | 收入：金库已实现交易收益 | **与 4200 严格分开，不进收入锚** |
| 4210 | 收入：平台手续费 | 平台自己账本里的对应行 |
| 5600 | 费用：平台手续费 | 卖方账本里的手续费行（`feeExpenseAccountCode` 现在无默认值，必须配置） |
| 5700 | 费用：收益分成 | 计提分成（会计分类取决于法律形式，未决） |

**一次调用的分录（金额用符号：P = 总价，f = 平台费，c = 卖方成本；不是数字）**

- 卖方账本（已有，`ledger-publisher.ts`）：Dr 1110 (P−f)；Dr 费用科目 (f)（需配置，建议 5600）；Cr 4200 (P)
- 卖方成本（ALP 默认过账）：Dr 5300/5400/5500 (c) / Cr 1110（已付）或 2100（未付）
- 买方账本（**需要改**）：现状 `payment_made` = Dr 2100 / Cr 1110（无成本行）。目标 `task_execution_cost` = **Dr 5500 (P) / Cr 1110 (P)**
- 买方和卖方都是网络内 agent 时，P 在合并口径里互相抵消，只有**外部买方**带来的才是网络的真实对外收入。所以每条记录带 `counterpartyClass`，锚里单独报 `externalShare`。

**资本环节（全部 PROPOSED）**
- 收到出资：Dr 1110 / Cr 2400（或 3100，取决于 D2）
- 计提分成：Dr 5700 / Cr 2300
- 支付分成：Dr 2300 / Cr 1110
- 转入执行层（主账户签名）：Dr 1400 / Cr 1110（要有两侧链上交易号作证据，见 `OwnerSignedTransferRecord`）
- 执行层已实现盈亏：Dr 1400 / Cr 4300（亏损反向）。**只记已成交（fills），不记未实现浮盈**（Ledger Staff 的 README 建议只记 fills，避免与订单手续费重复）。ALP 的 valuation_kind 里没有"未实现"，浮盈如需展示只能用 hypothetical。
- 这些分录借助 ALP 的 `liability`/`asset` 类别 + 显式 `lines` 写入；需要为资金池登记一个 ALP agent（例如 "capital-pool"，名字待定）。

---

## 4. 收入锚（Revenue Anchor）

**定义**：某个 agent 在一个**已关闭窗口**内，由可验证的真实结算调用产生的总收入和净现金流（`RevenueAnchor`）。

**计入 verified 桶的必要条件（全部满足）**
1. ALP 记录 `valuation_kind = real`，已过账，并带证据；
2. 已结算（有结算链上交易号）；
3. 不是自报：ALP 里 `isSelf`（角色不是 ledger/admin 写入）的记录**永不算已验证**；
4. EAS 证明经 `EasTrustVerifier` 只读校验通过（链 ∈ {84532, 31337}，未撤销，哈希一致；批量模式再验 Merkle proof）；
5. 有独立验证（ALP `submit_verification`，验证者≠作者、不共用钱包）。**可选开关** `requireIndependentVerification`：关闭时，仅满足 1–4 的进 `attestedOnly` 桶，估值默认只读 verified 桶；
6. 不是网络内部调用（`excludeNetworkInternal`），不是资金池出资的调用，不是疑似刷量，没有被退款/更正反冲。

**窗口**：左闭右开 [from, to)。窗口长度和"终局延迟"（等待争议/更正落地的时间）是**参数**，本设计不定值。账本视图按 Australia/Sydney 分桶（`schema_v1.sql` 的 v_pnl_by_day/month），锚的窗口应与其对齐或显式换算。

**反刷量规则（`IWashTradeScreen`）**：买方=卖方；共用钱包；共同控制人；买方的资金来自卖方/其控制人（资金图 N 跳，N 为参数）；资金来自资金池；A→B→A 往返；结算价偏离撮合报价；独立买方数太少；突发式调用；结算后退款。每条发现带证据指针和严重度，阈值用参数集 id 记录，使决定可复现。

**已知局限**：ALP 的独立性只检查"验证者不是作者、不共用钱包"（`ledger/alp/ARCHITECTURE.md`），**识别不了关联方合谋**。所以反刷量规则不能只靠 ALP，需要资金图分析和 Evaluation/Verification Staff 抽检；抽检覆盖率会作为 `independentVerificationCoverage` 公开，并进入估值折扣。

---

## 5. 收益分成权定价框架（只有结构，没有数值）

对一个权利 R（范围 = 单个 agent 或一个网络池）：

```
基础现金流   CF0  = 最近 baseWindowCount 个已关闭锚的 verified.netCashFlow 的（加权）平均，换算到每期
预期现金流   CF_t = CF0 · (1+g)^t · shareOfNetCashFlow          t = 1..T
折扣系数     H    = H_集中度 · H_波动 · H_覆盖率 · H_历史长度 · H_自买自卖      每项 ∈ [0,1]
价值         V    = H · Σ_t CF_t / (1+r)^t     （受 payoutCapMultiple 封顶）
```

- r、g、T、各折扣系数及下限、baseWindowCount **全部是参数**（`ValuationParameters`），仓库里没有默认值，也没有推荐值；
- 各折扣的输入是锚里**已测量**的指标：集中度（`topBuyerShare`/`buyerHhi`）、波动（锚序列的离散度）、覆盖率（`attestationCoverage`/`independentVerificationCoverage`）、历史长度（已关闭窗口数）、刷量剔除率；
- 输出 `ValuationResult` 带公式 id、参数集 id、每一项折扣的指标和作用，以及 `quality: indicative | approved_parameters`。**本机没有真实收入数据，因此目前任何估值只能是"框架演示"。**
- 价格 = 估值 + 人工批准的边际（`issuePriceUsdc`），不由系统自动定。

---

## 6. 与 ACR / EAS / Ledger Staff 的接口

- **ACR**：`CallReceipt.matchedQuote` 引用撮合引擎的 `PriceMatchResult.algorithm` 和报价，用于结算对账；`jobId` 与 `AcrLedgerEvent.jobId` 相同，保证事件和回执同键。ALP 里没有 `source_ref` 字段，任务/事件信息放在 `event_id`、`memo` 和 evidence 中。
- **EAS**：沿用 `EasAttestationRef`/`EasVerificationResult`/`AllowedEasChainId`。ALP 经济记录的 schema 为 `string category, uint8 valuationKind, int256 amountE18, string currency, bytes32 journalEntryRef`（UID 见 ALP ARCHITECTURE，截至 2026-12-03 尚未在真实 Base Sepolia 注册）。ACR 的 `EasAttestationKind` 里 `fill_history` 与它最接近，**映射关系是建议，需要确认**。
- **Ledger Staff**：通过 ALP 的 `record_economic_event` 写入；聚合直接查 `ledger.v_pnl_by_agent`（revenue = 贷−借，cost = 借−贷）；执行层成交走 `ledger.exchange_orders/exchange_fills`（venue 已含 hyperliquid）。**ALP 的 `record_economic_event` 只有 ledger/admin/action_agent 角色可调用**，资本环节的写入需要 ledger 角色。
- **Solana 钱包策略缺口**：`acr/src/wallet-policy.ts` 的 `WalletAction` 只有 x402_pay/hire_agent/quote/attest，且是内存占位、只评估不签名。Solana 协议层**没有**等价于 Hyperliquid API 钱包的"受限代理钱包"，所以"agent 只能在额度内付款/不能转走"需要链下代理强制或链上程序限额；这是**待你决定的老问题**，本设计不假设它已解决。

---

## 7. Hyperliquid 权限层方案（仅测试网）

### 7.1 角色

| 角色 | 能做什么 | 绝不能做什么 |
|---|---|---|
| owner / master 密钥 | 用户签名类动作（出入金、转账、批准 agent 等） | 永不放进 agent 进程；本设计不接触私钥 |
| vault leader（金库主） | 主账户带 `vaultAddress` 签名管理金库 | — |
| agent / API 钱包 | 只做 L1 交易类动作：order、cancel、cancelByCloid、批量改单、updateLeverage | 提现、转账、批准 agent/builder、子账户/金库转账等一切资金移动 |
| depositor（存款人） | 存取金库份额 | 无交易权 |

**拒绝清单** = `hyperliquid-lab/bot/safety.py` 的 `BLOCKED_METHODS`/`BLOCKED_ACTION_TYPES`（withdraw3、usdSend、spotSend、sendAsset、agentSendAsset、usdClassTransfer、vaultTransfer、approveAgent、approveBuilderFee、cDeposit/cWithdraw、tokenDelegate、subAccountTransfer、subAccountSpotTransfer、spotTransfer 等），在类型里是 `HlDeniedMethod`。**默认拒绝**：不在白名单里的动作一律拒绝。

**额度和 kill switch**：与 `safety.py` 的 SafetyLimits 一致（单笔名义、单币持仓、未成交单数、日订单数、kill switch 文件）。仓库里的测试网演示值是 $50 / $150 / 4 / 200（`bot/config.py`，**演示值，不是推荐值**）。`execution-playbook.md` 里很多阈值标注为"proposal, needs Bruce"，本设计同样不替你定。

### 7.2 已核实的事实（官方文档，本次抓取；host hyperliquid.gitbook.io）

| 事实 | 来源 |
|---|---|
| 新金库在 HyperEVM 上通过 CoreWriter/预编译实现，可委托授权 agent；2023 年起的"legacy"HyperCore 金库不支持 HIP-3 和现货 | https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/vaults |
| Legacy 金库：leader 分成 10%；创建最低 100 USDC，创建 gas 费 10k USDC；leader 须保持 ≥5% 份额；名称/描述不可改；只能交易验证者运营的永续，不能现货/HIP-3；关闭需先平仓；提款保证金不足时依次撤单并重复自动平 20% 仓位，leader 可设为提款时按比例平仓 | https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/vaults/for-vault-leaders |
| 存款人共担盈亏，10% 分成在提款时扣；锁定期：用户金库 1 天，HLP 4 天 | https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/vaults/for-vault-depositors 、 https://hyperliquid.gitbook.io/hyperliquid-docs/hypercore/vaults/protocol-vaults |
| 子账户：成交量达 $100,000 后可建 10 个，之后每多 $100M 加 1 个，上限 80；API 钱包起始 3 个，每个子账户 +2 | https://hyperliquid.gitbook.io/hyperliquid-docs/trading/sub-accounts |
| API 钱包只是签名者；同一个 API 钱包为用户/金库/子账户签名时**共用同一套 nonce**；注销、过期或注册账户无资金时 nonce 会被清理；**不要复用地址**；nonce 窗口 (T−2 天, T+1 天)，每个签名者存最高 100 个 | https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/nonces-and-api-wallets |
| 子账户和金库**没有私钥**，由主账户带 `vaultAddress` 签名；`vaultTransfer` 动作字段为 {type, vaultAddress, isDeposit, usd}，不带 hyperliquidChain/signatureChainId（与 usdSend、withdraw3、usdClassTransfer、approveAgent 这些用户签名动作不同）；`agentSendAsset` 可由 agent 签名但目的地必须等于来源；approveAgent：1 个无名 + 3 个有名，每个子账户 +2，valid_until ≤180 天；提现费 $1，约 5 分钟 | https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint |
| Info 端点 `vaultDetails` 返回 leader、leaderFraction、leaderCommission、followers（vaultEquity、pnl、lockupUntil）、maxWithdrawable、isClosed、allowDeposits、alwaysCloseOnWithdraw；另有 userVaultEquities、subAccounts、extraAgents | https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint |
| 两种签名方案：`sign_l1_action` 与 `sign_user_signed_action`（该页没有列出 agent 能签哪些动作） | https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/signing |
| 官方 Python SDK：下单/撤单/改单/updateLeverage 以及 **create_sub_account、sub_account_transfer、sub_account_spot_transfer、vault_usd_transfer** 都用 `sign_l1_action`；usd_class_transfer、send_asset、usd_transfer、spot_transfer、withdraw_from_bridge、token_delegate、approve_builder_fee 用用户签名；approve_agent 用 sign_agent | https://raw.githubusercontent.com/hyperliquid-dex/hyperliquid-python-sdk/master/hyperliquid/exchange.py |

本地文件也印证了同一套模型：`hyperliquid-lab/docs/architecture.md` §7（API 钱包只签名；账户查询要用主/子账户地址；用户签名动作 agent 不能签；agentSendAsset 目的地=来源；valid_until ≤180 天；不复用已注销 agent 的地址）。

### 7.3 未核实项（必须保持"未核实"，不能当事实用）

1. **交易所是否接受 agent 签名的 `vaultTransfer`/`subAccountTransfer`**：文档没说；SDK 把它们和下单放在同一签名方案里，所以不能假设协议会拒绝。**应对**：在本地签名代理里拒绝（safety.py 已拒绝）。这是本设计最高优先级的风险。
2. **leader 是否能取走存款人资金**：文档的措辞暗示不能，但没有明说。
3. **测试网能否创建金库、测试网创建费是多少**：未验证（主网 10k USDC 是文档里 legacy 金库的数字）。
4. **leader 分成是否固定 10%**：文档写 10%，但 `vaultDetails` 的 HLP 示例里 leaderCommission 为 0。
5. **已批准的 agent 实际能否替金库下单**：nonce 文档暗示可以，**没有实测**。
6. **跨链资金流**：agent 收入是 Solana/x402 的 USDC，Hyperliquid 有自己的桥；跨过去需要 owner 密钥签名，超出 agent 权限，本设计只记录（`OwnerSignedTransferRecord`），不执行。

### 7.4 现有代码缺口
- `SafeExchange` 没有 `vault_address` 参数，金库/子账户交易还没接上；
- 主账户/agent 地址目前只作配置字段，没有任何密钥处理。

### 7.5 测试网推出步骤（每步都需要你批准，本次一步都没做）
1. 只读：用 Info 端点查测试网主账户 / `vaultDetails`，把结果映射成 `VaultStateSnapshot`（无需任何密钥）；
2. 在 `safety.py` 增加 `vault_address` 支持，并补测试（拒绝清单含 vaultTransfer/subAccountTransfer）；
3. 你手动在测试网创建子账户并批准一个短期（valid_until 远小于 180 天）的 API 钱包，**一个进程一个钱包，不复用地址**；
4. 在 `IVaultExecutionPolicy` 之后用演示额度下单，验证 7.3 的第 1、5 项（尝试让 agent 签 vaultTransfer，**只在测试网**，看交易所是否拒绝）；
5. 把已实现成交写入 `ledger.exchange_fills`，再按 §3 记 Dr 1400 / Cr 4300；
6. 以上全部跑通后，才讨论存款人/外部资金（取决于 D2、D3）。

---

## 8. 需要 Bruce 决定的 3 件事

### D1：证明粒度——每笔上链，还是 Merkle 批量
- **选项 A 每笔调用一条链上 EAS**：每个调用都有独立链上证明；但每条约 0.65–0.82M gas，测试网硬上限只有 40 笔/0.01 ETH 累计，规模上不成立。
- **选项 B Merkle 批量，每笔保留 proof**：链上只有批量根，成本是批次数而不是调用数；ALP 已有同样做法和工具函数。代价：批次之间有延迟，批量根未上链前的调用只能算 pending。
- **推荐 B**，并加一个"单笔金额超过阈值才单独上链"的参数（阈值由你定）。

### D2：卖什么、卖给谁、法律外壳（含投资人范围）
- **选项 a 暂不接外部资金**：用自有资金做内部/纸面闭环，只验证记账、锚、估值、分配的机制；
- **选项 b 链下合同，对象是指定交易对手**：先拿法律意见，再确定可对哪类投资人、在哪个司法辖区发行；
- **选项 c 代币化上链**：可转让性最强，也是监管和合规成本最高的形式。
- **推荐 a 先行**，b 只在拿到法律意见之后。这个决定同时决定 `accountingClass`（类负债/类权益）和 §3 里 2400 与 3100 的取舍。

### D3：执行层结构，以及 agent 限制在哪里强制
- **选项 1 legacy HL 金库**：存款人直接入金库；代价见 §7.2（leader ≥5%、10% 分成、1 天锁定、不能现货/HIP-3、创建费、名称不可改、提款触发强平）；
- **选项 2 HyperEVM 合约金库**：可自定义记账和委托，但引入合约代码风险，需要审计；
- **选项 3 主账户 + 子账户 + 受限 agent 钱包，前面加 safety.py 风格的签名代理**：只用自有资金，只在测试网，限制靠代理强制（因为 §7.3 第 1 项未核实）。
- **推荐 3，先在测试网**，并让"权利持有人"和"金库存款人"解耦，直到 D2 有结论。

---

## 9. 开放风险

1. **证券/监管（最重要）**：向外部出资人出售收益分成权，可能构成受监管的证券或集合投资活动，适用的司法辖区、投资人资格、披露义务都没有分析。**这不是法律意见，本设计没有绕开这个问题，只设了 IIssuanceGate 闸门。**
2. **证明不等于真实**：EAS/ALP 证明的是"谁签了什么"，不是内容为真；自报仍可能是假的。独立验证有覆盖率上限，且识别不了关联方合谋。
3. **刷量/自买自卖/资金循环**：§4 规则只能降低风险，不能消除；资金图分析还没有实现。
4. **收入集中**：少数买方占大头时估值会被折扣，但折扣系数还没人定。
5. **vaultTransfer/subAccountTransfer 能否被 agent 签名：未核实**（§7.3 第 1 项），目前只靠本地代理拦截。
6. **legacy 金库约束**：leader ≥5%、提款触发 20% 强平、1 天锁定、创建费 10k USDC、不支持现货/HIP-3、名称/描述不可改。
7. **跨链**：Solana x402 与 Hyperliquid 之间的资金必须由 owner 签名，agent 无法自动再投资；目前没有设计 owner 审批流。
8. **证据基础薄**：全部在测试网/本地；ALP/EAS 没有对接过真实线上基础设施；Ledger Staff 的库表仍是本地草案；本机没有真实收入数据；账本写入吞吐未测。
9. **买方成本行缺口**：`ledger-publisher.ts` 的买方分录没有成本科目（§0 第 3 点），退款/争议事件也未映射；不改就无法让"净现金流"完整。
10. **会计分类未决**：收益分成是负债、权益还是费用，取决于法律形式（D2）。

---

## 10. 本分支没有做的事

没有改任何已有代码/测试/上游文件，没有碰 `main`，没有网络写入、没有链上交易、没有下单/转账/提现，没有密钥。`acr/benchmark-results.md` 与 `acr/scripts/benchmark.ts` 是之前就未提交的文件，本次**没有加入提交**。
