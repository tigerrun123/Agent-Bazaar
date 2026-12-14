> **总纲提示：** 本设计必须遵守 `acr/docs/financial-design-framework.md`（Agent 生态金融设计四件套 / Agent Exchange 金融设计总纲）。

# ACR 责任层（responsibility layer）设计稿 v0.1

状态：**供 Bruce 评审的设计，不是实现，不是法律意见。** 分支 `custody-responsibility-layer`（基于 `micro-contract-layer` 的 `dc7d325`）。配套类型：`acr/interfaces/responsibility.ts`（只有类型）；纯函数：`acr/src/liability-cap.ts`、`acr/src/liability-attribution.ts`。

---

## 0. 结论先行

1. **责任层本地完全为空**：没有任何责任/SLA/争议/归属组件。本文与接口全部是**新设计**。
2. **分层**：散户走标准格式的 EULA 类条款（不可谈判），机构走可谈判 SLA。两者都翻译成微合约模板里的条款（新增 `ResponsibilityClause`，是对 `MicroContractTemplate.clauses` 的**加法扩展，本次没有改 `contract.ts` 或模板 schema**）。
3. **赔偿上限推荐混合口径 `hybrid_min`**：`C = min(k·P, max(0, M − U))`，其中 `P` 是本次调用金额，`k` 是倍数，`M` 是月累计上限，`U` 是本月已赔付额。它同时限制单笔和月度敞口，便于和托管池水位联动。`k、M` 都是参数，本文不给推荐数值。
4. **仲裁：每份合约在签约时二选一，只选链上或只选链下，写进合约正文并被 `contractHash` 和双方签名覆盖；一个争议不会同时经过两者。** 金额阈值只能在**签约前**决定模板的默认/允许选项。这与 Bruce 的总纲一致；我最初设想的"小额链上、大额链下"的混合路由已按此调整，不再是升级路径。
5. **责任归属规则可执行**：按固定顺序检查证据（买方原因 → 溯源字段缺失 → 部署方越权 → 代码与已证明版本不符 → 开发者缺陷 → 模型提供方违约 → 都没有），第一条命中即定责。**证据不足时默认由部署方作为面对交易对手的第一责任方，并保留向开发者/模型提供方的追偿权**，避免三方互相推诿导致对手方无人可找。
6. **新增字段与原因码都是新提议**：`agentVersionHash、modelIdHash、deployerIdHash、policyHash、liabilityTier、attributionResultHash` 等，没有任何一个已存在于本地。已存在的 Verification Staff 原因码只有 8 个（`/workspace/verification-staff/verifier/reason_codes.py`）。
7. **法律免责有边界**：EULA 免责不能排除强制性法律下不可排除的保障。Bruce 在悉尼，澳大利亚消费者法（ACL）下的消费者保障属于需要律师确认的事项；其它司法辖区也各有强制规则。本文不构成法律意见。

---

## 1. 已验证存在 vs 新增

| 事物 | 状态 | 证据 |
|---|---|---|
| 微合约模板与条款（付款触发、交付、验收、签名、违约、争议） | **存在（设计 + schema）** | `acr/interfaces/contract.ts`、`acr/schemas/micro-contract-template.schema.json` |
| `DisputeClause.resolver`：`none / verification_staff_advisory / human_arbitrator` | **存在（设计）**，但**没有"链上/链下"二选一字段** | `acr/interfaces/contract.ts` 第 153–158 行 |
| 结算门与合约原因码（CONTRACT_MISSING 等，均为当时的新提议） | **存在（实现为纯函数）** | `acr/src/settlement-gate.ts` |
| Verification Staff 原因码 8 个 | **存在** | `/workspace/verification-staff/verifier/reason_codes.py` |
| ALP 公共字段含 `modelVersion` | **存在** | `ledger/alp/src/schemas.ts` 的 `COMMON_FIELDS` |
| ALP `agent_identity` 含 `agentWallet, agentRole`；`evolution` 含 `fromVersion, toVersion` | **存在** | `ledger/alp/src/schemas.ts` 的 `TYPE_FIELDS` |
| 责任条款、上限计算、争议、归属、新增证明字段 | **不存在，新增** | — |

ALP 的 `modelVersion` 是记录层面的模型版本字符串，**不等于**这里提议的 `modelIdHash`；两者关系需要定义。

---

## 2. 分层结构与条款

| | 散户（retail） | 机构（institutional） |
|---|---|---|
| 形式 | 标准格式 EULA 类条款，不可谈判（`negotiable = false`） | 可谈判 SLA（`negotiable = true`） |
| 救济 | 退还费用、服务抵扣、重新履行等合同救济；**不排除强制法下不可排除的保障** | 按 SLA 约定：可用性/延迟/准确率目标、补偿时间表、责任上限 |
| 上限 | 按模板固定的上限策略 | 可谈判，但仍受池子水位约束 |
| 仲裁 | 模板给出默认场地，签约时固定 | 双方谈判选定场地，签约时固定 |

**翻译成微合约条款**（与 `contract.ts` 现有字段的对应）

| 责任条款 | 落到哪里 |
|---|---|
| 责任层级 `tier` | 新增 `ResponsibilityClause.tier`（retail / institutional） |
| 救济种类 | 新增 `remedies`；与现有 `BreachClause`（`sellerNonDelivery`、`sellerNonConforming` 等的 `remedy`）保持一致，冲突时以更具体的为准（需定规则） |
| 上限策略 | `capPolicyId` → `LiabilityCapPolicy` |
| 强制法保留 | `mandatoryLawCarveOut` 文本，必须存在 |
| 争议 | 现有 `DisputeClause`（`openWithin`、`resolver`、`governingLaw`）+ 新增 `ArbitrationChoice`（`venue: onchain / offchain`） |
| SLA 指标 | `SlaTerms`：可用性、延迟 p95、准确率、响应时间、补偿时间表，全部为参数 |

---

## 3. 赔偿上限设计

**符号**：`P` 本次调用金额；`k` 单次倍数；`M` 月累计上限（按卖方–买方对计）；`U` 本期已赔付额；`L` 已证明损失；`μ_tier` 池子档位乘数（可选）。

| 口径 | 公式 | 优点 | 缺点 |
|---|---|---|---|
| 单次倍数 | `C = k·P` | 简单，和单笔交易挂钩 | 大量小额调用累积时月度敞口不受控 |
| 月累计 | `C = max(0, M − U)` | 控制月度总敞口 | 单笔大额调用可能吃掉整月额度 |
| 混合取小 `hybrid_min` | `C = min(k·P, max(0, M − U))` | 同时限制单笔与月度 | 参数多一个 |
| 混合取大 `hybrid_max` | `C = max(k·P, max(0, M − U))` | 对被偿方更宽松 | 敞口更大，不利于池子 |

最终赔付 `payable = min(L, C')`，其中 `C'` 是 `C` 经过档位乘数、绝对下限、绝对上限调整后的值。

**示例（全部是 example parameter, to be decided，仅为演示算法）**：设 `k = 2`、`M = 100`、`U = 80`、`P = 10`、`L = 1000`（单位省略）。则 `k·P = 20`，`M − U = 20`；`hybrid_min` 与 `hybrid_max` 都得 20；`payable = min(1000, 20) = 20`。若 `U = 10`，则 `M − U = 90`，`hybrid_min = 20`，`hybrid_max = 90`。这些数字只用于说明，不代表建议。实现：`acr/src/liability-cap.ts`，缺少所需参数会报错而不是猜默认值。

**与池子水位联动**：`C' = μ_tier · C`，其中 `μ_green ≥ μ_yellow ≥ μ_red`（数值待定）。池子处于 red/halt 时，新签合约的上限收紧；已签合约的上限**不追溯修改**（否则破坏签约时的约定），只影响新合约。

---

## 4. 争议仲裁：每份合约签约时二选一

**规则**
1. 每份合约在**签约时**确定 `ArbitrationChoice.venue ∈ {onchain, offchain}`，写入合约正文，因此被 `contractHash` 与双方签名覆盖，签约后不可更改。
2. 一个争议只走合约里固定的那一个场地，**不存在"先链上后链下"的升级**。
3. 金额阈值只能在签约前影响**模板的默认/允许选项**（`ArbitrationTemplateRule.defaultOffchainAboveAmount` 等，参数）。签约后金额不再改变场地。
4. 争议没有 `arbitration` 或 `fixedAtSigning = false` → 不可路由（`ARBITRATION_VENUE_MISSING`）；提交的场地与合约固定的不一致 → `ARBITRATION_VENUE_MISMATCH`。

| 场地 | 怎么裁决 | 适用 | 依赖 |
|---|---|---|---|
| `onchain` | 由确定性规则根据系统证据自动判定：合约哈希 + EAS 证明 + ALP 记录 + 结算门决定 + 交付/验收通知 | 证据充分、规则可判定的争议（如未交付、哈希不符、超时） | 结算门（`settlement-gate.ts`）与 Verification Staff 的检查；**注意**：Verification Staff 的语义法官目前是失败闭合占位（未配置即 JUDGE_UNAVAILABLE），不能做主观判断 |
| `offchain` | 由合约指定的仲裁机构/人工仲裁按约定规则裁决 | 需要主观判断、证据不足或金额/影响较大的情形 | 仲裁机构、规则、费用分担均未定 |

**证据**：合约哈希（`contractHash`）、EAS 证明（只说明谁签了什么，不说明内容为真）、ALP 记录（含证据哈希）、结算门决定、Verification Staff 的 verdict。链上场地只能处理这些证据能判定的事项；判不了的争议若合约选了链上，结果是"证据不足"，按合约约定处理，**不能改投链下**。

**与现有 `DisputeClause.resolver` 的关系**：`resolver` 描述"谁来判"，`venue` 描述"在哪个场地判"。建议的映射：`onchain` ↔ 确定性规则（可借助 `verification_staff_advisory` 作为证据来源）；`offchain` ↔ `human_arbitrator`。这是提议，`contract.ts` 本次未改。

---

## 5. 责任链：开发者 / 部署方 / 模型提供方

**新增溯源字段（草稿，不注册）**：`agentVersionHash`（产生输出的 agent 代码版本哈希）、`modelId`/`modelVersion`、`deployerId`（本次运行 agent 的部署方）、`policyHash`（当时生效的钱包策略/能力声明/SLA 的哈希）。EAS 扩展列草稿见 `interfaces/responsibility.ts` 的 `ResponsibilityEasExtensionField`。

**可执行的归属规则（按顺序，第一条命中即停；实现 `acr/src/liability-attribution.ts`）**

| 顺序 | 条件（都是经验证确认的事实，不是当事方自述） | 结论 |
|---|---|---|
| R0 | 损失由买方自身输入/指令或误用造成 | 买方承担 |
| R1 | 溯源字段缺失（`agentVersionHash`、`deployerId`、`policyHash` 任一缺失） | **默认部署方**为面对对手方的第一责任方，保留向开发者、模型提供方追偿；原因 `ATTRIBUTION_EVIDENCE_INSUFFICIENT` |
| R2 | 部署方超出声明能力，或违反当时策略 | 部署方承担 |
| R3 | 实际运行代码与已证明的版本哈希不符 | 部署方承担，保留向开发者追偿（谁改的代码此处不判定） |
| R4 | 开发者缺陷与模型提供方违约**都**被确认 | 冲突：默认部署方，保留对两者的追偿；原因 `ATTRIBUTION_CONFLICTING_EVIDENCE` |
| R5 | 仅开发者缺陷被独立验证确认 | 开发者承担 |
| R6 | 仅模型提供方违反其公开条款 | 模型提供方承担 |
| R7 | 以上都没有确认 | **默认部署方**，保留追偿；原因 `ATTRIBUTION_EVIDENCE_INSUFFICIENT` |

**为什么默认部署方**：交易对手直接面对的是部署并运营该 agent 的一方，部署方也最容易掌握运行配置；让它先对对手方负责，再向开发者/模型提供方追偿，可以避免"三方踢皮球"导致对手方无人可找。这是**合同层面的默认安排**，不是法律结论；开发者、模型提供方是否能通过合同把责任转给部署方，以及强制法是否限制这种安排，需要律师判断。

**怎么写进合约与证明**
- 合约正文加入：责任层级、上限策略 id、仲裁场地、溯源字段的承诺（哈希）、默认归属规则的引用（规则版本 id）。
- 证明：把上述新增列作为 EAS 扩展字段草稿；先走"路径 0"（放进 ALP 现有 evidence 条目，见 `acr/docs/micro-contract-layer.md` `6）可避免改 schema。
- 归属结果本身也可以哈希后记录（`attributionResultHash`）。

---

## 6. 新提议的原因码与字段（全部 NEW）

原因码：`CLAIM_EVIDENCE_INCOMPLETE`、`CLAIM_EXCEEDS_CAP`、`CLAIM_OUTSIDE_WINDOW`、`CLAIM_DUPLICATE`、`CLAIMANT_NOT_PARTY`、`POOL_TIER_BLOCKS_PAYOUT`、`ATTRIBUTION_EVIDENCE_INSUFFICIENT`、`ATTRIBUTION_CONFLICTING_EVIDENCE`、`ARBITRATION_VENUE_MISSING`、`ARBITRATION_VENUE_MISMATCH`。复用已有名字：`OK`、`CHECK_NOT_RUN`；`CONTRACT_MISSING` 是上一分支提议的，本地原本不存在。

---

## 7. 与其它层的衔接
- **微合约**：责任条款、上限、仲裁场地都进合约正文，受哈希与签名保护。
- **结算门**：争议未决（`DISPUTE_OPEN`）时结算被阻塞，与责任层的争议状态一致。
- **托管池**：赔付由责任层决定金额（不超过上限），再由托管层按权限矩阵批准与支付；池子档位影响新合约上限。
- **资本闭环**：赔付与追偿影响净现金流，是否进入收入锚需要定义（建议不计入收入）。

---

## 8. 需要 Bruce 决定的点（责任部分）
1. **散户/机构如何划分**，以及谁来判定。
2. **上限口径**：是否采用 `hybrid_min`；`k、M` 与档位乘数的数值。
3. **仲裁**：模板默认场地怎么定；链下仲裁机构；费用分担。
4. **默认归属**：是否接受"证据不足时部署方先负责、保留追偿"。
5. **溯源字段**：由谁签发、如何验证 `agentVersionHash` 与实际运行代码一致。
6. **EULA 免责的边界**：需要律师确认强制法下不可排除的保障。

## 9. 开放风险
1. **消费者法**：澳大利亚消费者法下的消费者保障不可排除，EULA 免责条款的效力有边界；其它司法辖区也有类似强制规则。需律师确认。
2. **可执行性**：agent 不是法律主体，责任最终落在哪个法律主体上未定。
3. **证据不足**：溯源字段依赖诚实签发；证明只说明谁签了什么。
4. **主观判断**：链上场地无法处理需要主观判断的争议，而合约已固定场地，可能出现"判不了"。
5. **上限与公平**：上限过低可能被认为不公平或无效（取决于法律）。
6. **未实现**：所有责任层逻辑目前只有纯函数（上限、归属）与类型，没有争议流程实现。
