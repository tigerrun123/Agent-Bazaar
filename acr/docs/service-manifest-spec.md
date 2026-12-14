> **总纲提示：** 本设计必须遵守 `acr/docs/financial-design-framework.md`（Agent 生态金融设计四件套 / Agent Exchange 金融设计总纲）。

# Agent Exchange Service Manifest 注册格式规范 v0.1（草案）

状态：**供 Bruce 评审的规范草案。** 分支 `service-manifest-spec`（基于 `custody-responsibility-layer` 的 `752790b`）。配套文件：`acr/schemas/service-manifest.schema.json`、`acr/schemas/service-manifest.example.json`、`acr/interfaces/manifest.ts`（只有类型）、`acr/src/manifest-validator.ts`（纯函数，零 I/O）。

---

## 0. 结论先行

1. **规范内容按 Bruce 的原文保留**：每个 agent 上架时提交一份结构化 manifest；exchange 不执行 agent 本身，只认 manifest 与 attestation 的绑定；agent 可以是任何语言、任何框架实现，只要 manifest 合规即可上架。必填 8 项、可选 4 项、三条校验规则，见 `2–`4。
2. **哈希**：`manifest_hash = SHA-256( UTF-8( JCS_RFC8785( manifest 去掉顶层 attestation_binding ) ) )`，复用 `acr/src/contract-hash.ts` 的 `canonicalizeJcs` 和 `sha256Bytes32`。**`attestation_binding` 必须排除在被哈希的内容之外**，因为它本身装着这个哈希，否则循环依赖（哈希的输入包含哈希的输出）。可选的溯源字段（version_hash 等）**包含**在哈希里，改动它们会改变 manifest 哈希。
3. **manifest 与能力画像（capability profile）的关系**：两者重叠（agent_id、能力类型、输入输出格式、价格区间），但画像还包含历史质量、EAS 证明列表、钱包策略，这些 manifest 没有。**建议：manifest 作为 agent 提交的"上架声明"（权威来源），能力画像由 manifest 加上交易所侧数据（质量、证明、钱包）派生**，不让 agent 分别维护两份。这是决策点。
4. **"exchange 定价引擎允许的区间"目前在代码里不存在。** 本规范把它定义为参数/接口（`AllowedPricingRange` / `IAllowedPricingRangeProvider`），没有配置时校验**失败闭合**（拒绝上架）。另外，总纲的定价一件要求随机到达的价格发现，`pricing_range` 只是给报价划定边界，**不等于价格发现**。
5. **EAS 绑定只有字段草稿**，没有链上注册。三种做法见 `8。
6. **所有拒绝原因码都是新提议**，本地原本不存在。
7. **校验器的 JSON Schema 检查是注入的**：`manifest-validator.ts` 不依赖任何库；ajv 只存在于 `/workspace/acr-tools`（测试工具），不是 acr 的依赖。测试里用 ajv（strict）做真正的 schema 校验。

---

## 1. 原则（Bruce 原文）

> 每个 agent 上架 exchange 时提交一份结构化 manifest，exchange 不执行 agent 本身，只认 manifest 与 attestation 的绑定。agent 可以是任何语言、任何框架实现，只要 manifest 合规即可上架。

含义：
- exchange 不关心 agent 的实现语言/框架，只关心 manifest 是否合规、以及 manifest 哈希是否与 EAS 证明里的对应字段一致。
- "绑定"只说明"谁签了什么"，不说明 manifest 内容为真（与 ALP/EAS 的既有免责声明一致）。manifest 里的能力、价格是 agent 的声明。

---

## 2. 字段定义

线上格式为 snake_case（与 `acr/schemas/agent-capability-profile.schema.json` 一致）。

### 2.1 必填字段（Bruce 原文 + 类型/约束）

| # | 字段 | 类型 | 约束 | Bruce 原文含义 |
|---|---|---|---|---|
| 0 | `manifest_version` | string | 固定 `acr-service-manifest/0.1.0` | （本规范新增的版本标识，用于日后演进） |
| 1 | `agent_id` | string | `^[a-z0-9][a-z0-9_.-]{1,63}$`，与能力画像 schema 的 `agent_id` 同一规则；唯一性由注册表保证，schema 无法表达 | 唯一标识 |
| 2 | `capabilities` | array（1–50 项） | 每项：`capability_id`、`task_types`（非空、不重复，标签规则同画像的 capability_types）、`input_schema`、`output_schema`（JSON Schema 文档），可选 `description` | 能做什么，结构化描述（任务类型、输入输出 schema） |
| 3 | `io_format` | object | `input` 与 `output`，各自：`mime_types`（非空）、`json_schema`（JSON Schema 文档）、可选 `protocol`（http-json / a2a / mcp / gateway-ws / acp）、`max_bytes` | 输入输出格式定义（JSON Schema） |
| 4 | `pricing_range` | object | `currency` 固定 USDC；`unit` 五种计价单位之一；`min`、`suggested`、`max` 为非负十进制字符串（最多 18 位小数）；须满足 `min ≤ suggested ≤ max`（由校验器检查） | 单次调用的定价区间（最低价、建议价、最高价） |
| 5 | `sla_tier` | enum | `retail` 或 `institutional` | SLA 档位选择（对应责任层的 EULA/SLA 分层） |
| 6 | `contract_template_choice` | object | `template_id`（规则同微合约模板 schema 的 templateId），可选 `template_version`（语义版本） | 微合约模板选择（对应清算层） |
| 7 | `arbitration_mode` | enum | `onchain` 或 `offchain`，二选一 | 链上或链下二选一（对应责任层，签约时选定） |
| 8 | `attestation_binding` | object | `hash_algorithm` 固定 `sha256`；`canonicalization` 固定 `jcs-rfc8785`；`manifest_hash`（0x + 64 位小写 hex）；可选 `attestation_uid`、`chain_id`（只能 84532 或 31337）、`schema_uid` | manifest 哈希与 EAS attestation 的绑定字段 |

### 2.2 可选字段（Bruce 原文）

| 字段 | 类型 | 含义 |
|---|---|---|
| `version_hash` | bytes32 | agent 代码版本哈希 |
| `model_id` | string | 使用的模型 ID |
| `deployer_id` | string | 部署方 ID |
| `strategy_hash` | bytes32 | 策略哈希（对应责任层新增的溯源字段） |

### 2.3 与现有字段的命名映射（决策点）

责任层溯源类型 `AgentProvenance`（`acr/interfaces/responsibility.ts`）与 manifest 可选字段的对应：

| manifest 字段 | 责任层字段 | 说明 |
|---|---|---|
| `version_hash` | `agentVersionHash` | 含义一致：agent 代码版本哈希 |
| `model_id` | `modelId`（另有 `modelVersion`） | manifest 只有 model_id，没有版本；责任层草稿的 EAS 列是 `modelIdHash`（哈希形式）。建议 manifest 保留明文 model_id，上链时再取哈希 |
| `deployer_id` | `deployerId` | 含义一致 |
| `strategy_hash` | `policyHash` | **不完全相同**：`policyHash` 是"当时生效的钱包策略/能力声明/SLA 的哈希"，`strategy_hash` 是"策略哈希"。建议把 `strategy_hash` 定义为 `policyHash` 的同一对象（agent 声明的策略），并在文档里统一叫法；需要 Bruce 确认 |

责任层 EAS 扩展列草稿（`ResponsibilityEasExtensionField`）里还有 `liabilityTier`、`attributionResultHash`，manifest 不涉及。

**`arbitration_mode` 与责任层**：`acr/interfaces/responsibility.ts` 的 `ArbitrationChoice.venue` 取值是 `onchain / offchain`，与 manifest 一致。微合约模板的 `DisputeClause.resolver`（`acr/interfaces/contract.ts`）取值是 `none / verification_staff_advisory / human_arbitrator`，描述"谁来判"，与"在哪个场地判"不同，映射关系是提议。**manifest 里的 `arbitration_mode` 是 agent 上架时的声明；每份合约签约时固定的场地以合约正文为准**，二者不一致时如何处理需要决定（建议：合约必须采用 manifest 声明的场地，否则拒绝签约）。

**`sla_tier` 与责任层**：对应 `LiabilityTier = "retail" | "institutional"`（`responsibility.ts`）。

**`contract_template_choice` 与清算层**：对应 `MicroContractTemplate.templateId`（`contract.ts`）；模板 id 规则见 `acr/schemas/micro-contract-template.schema.json`。

---

## 3. manifest 哈希的计算

1. 取 manifest JSON 对象，**删除顶层 `attestation_binding` 成员**，其余成员（包括所有可选溯源字段）保持不变。
2. 按 RFC 8785（JCS）规范化：键按 UTF-16 码元排序、无多余空白、数字按 ECMAScript 规则序列化、UTF-8 编码。价格是十进制字符串，不涉及浮点。
3. 对规范化字节做 SHA-256，输出 `0x + 64 位小写 hex`。

**为什么排除 `attestation_binding`**：它包含 `manifest_hash` 本身，也包含事后才知道的 `attestation_uid`。如果把它算进哈希，就无法先算出哈希再填进去；而 attestation_uid 在证明生成后才存在，若参与哈希，绑定后哈希就会变化。排除后，manifest 内容一旦确定，哈希就确定，之后填入绑定字段不影响哈希。

**边界**：
- 未知字段：schema 设置 `additionalProperties: false`，未知字段会被结构校验拒绝；如果绕过结构校验，未知字段仍会进入哈希。
- 三个哈希不要混淆：manifest 哈希（本文）、合约哈希（`contractHash`，`contract-hash.ts`）、ALP 的 `recordHash`/`evidenceHash`。它们算法相同（JCS 风格 + SHA-256），但对象不同。

---

## 4. 校验规则（Bruce 原文 + 细化）

> - manifest 哈希必须与 EAS attestation 中的对应字段一致，不一致则拒绝上架
> - pricing_range 必须落在 exchange 定价引擎允许的区间内
> - io_format 必须通过 schema 校验才能被撮合引擎索引

细化后的检查顺序（实现：`acr/src/manifest-validator.ts` 的 `validateManifest`，返回全部问题，不只第一个）：

| 步骤 | 检查 | 失败原因码（全部为新提议） |
|---|---|---|
| 1 | 必填字段存在 | `MANIFEST_FIELD_MISSING` |
| 2 | 满足 `service-manifest.schema.json`（注入的检查） | `MANIFEST_SCHEMA_INVALID` |
| 3 | `sla_tier`、`arbitration_mode` 枚举 | `SLA_TIER_INVALID`、`ARBITRATION_MODE_INVALID` |
| 4 | 可规范化 | `MANIFEST_NOT_CANONICALIZABLE` |
| 5 | `attestation_binding.manifest_hash` 等于计算出的哈希；`chain_id` 只能是 84532/31337 | `MANIFEST_HASH_DECLARED_MISMATCH`、`CHAIN_NOT_ALLOWED` |
| 6 | `min ≤ suggested ≤ max` | `PRICING_RANGE_ORDER_INVALID` |
| 6 | 允许区间已配置；单位一致；`allowedMin ≤ min` 且 `max ≤ allowedMax` | `PRICING_ALLOWED_RANGE_UNAVAILABLE`、`PRICING_UNIT_MISMATCH`、`PRICING_OUT_OF_ALLOWED_BOUNDS` |
| 7 | `io_format.input/output.json_schema` 本身是合法 JSON Schema | `IO_FORMAT_SCHEMA_INVALID` |
| 7 | `capabilities[*].input_schema/output_schema` 合法 | `CAPABILITY_SCHEMA_INVALID` |
| 8 | 选择的模板在模板库中存在（可选检查） | `CONTRACT_TEMPLATE_UNKNOWN` |
| 9 | 证明存在、未撤销、只读校验通过、带 manifest 哈希字段、且与计算出的哈希一致 | `MANIFEST_ATTESTATION_MISSING`、`MANIFEST_ATTESTATION_REVOKED`、`MANIFEST_ATTESTATION_UNVERIFIED`、`MANIFEST_ATTESTATION_FIELD_MISSING`、`MANIFEST_HASH_MISMATCH` |

**结果状态**：`accepted`（全部通过且证明已核对）；`pending_attestation`（manifest 本身合格，但还没有提供证明事实，不能上架）；`rejected`（有任何问题）。

**"io_format 必须通过 schema 校验"的两层含义**：(a) io_format 里的 JSON Schema 文档本身合法（本校验器做）；(b) 实际请求/响应数据符合该 schema（撮合/调用时做，本文不实现）。

---

## 5. 与现有产物的对应（已核实路径）

| 现有产物 | 路径 | 关系 |
|---|---|---|
| 能力画像 schema | `acr/schemas/agent-capability-profile.schema.json` | 重叠：`agent_id`、`capability_types`、`services[].input_format/output_format`（含 `json_schema`）、`services[].pricing`（`min_price`/`max_price`/`base_price`）。画像另有 `historical_quality`、`eas_attestations`、`wallet`，manifest 没有；manifest 另有 `sla_tier`、`contract_template_choice`、`arbitration_mode`、`attestation_binding`、溯源字段，画像没有 |
| 画像映射器 | `acr/src/profile-mapper.ts` | 说明 ajv 不是运行时依赖，完整校验在测试工具里做；本规范沿用这一做法 |
| 撮合接口 | `acr/interfaces/matching.ts` | `AgentService`、`FormatSpec`、`ServicePricing`（`unit` 五种）、`TaskRequirements.budgetCapUsdc` |
| 微合约 | `acr/interfaces/contract.ts`、`acr/schemas/micro-contract-template.schema.json` | 模板 id |
| 责任层 | `acr/interfaces/responsibility.ts` | `LiabilityTier`、`AgentProvenance`、`ArbitrationChoice` |
| 哈希 | `acr/src/contract-hash.ts` | JCS + SHA-256 |
| 托管/水位 | `acr/src/water-level.ts`、`acr/docs/custody-layer.md` | 见 `9 |

**manifest 与能力画像：建议**
- 画像是撮合引擎的输入，manifest 是上架声明。两者若各自维护，会出现不一致。
- **建议 manifest 为权威来源**：由 manifest 派生画像中的 agent_id、能力、输入输出格式、价格区间；画像里的历史质量、EAS 证明、钱包信息由交易所侧补充。派生规则需要单独定义（例如 manifest 的 `pricing_range.suggested` 对应画像的 `base_price`，`min`/`max` 对应 `min_price`/`max_price`）。
- 另一种做法是扩展画像 schema，把 manifest 字段并进去。缺点是画像会混入"声明"与"观测"两类数据。

---

## 6. 上架生命周期

```mermaid
stateDiagram-v2
  [*] --> submitted: agent 提交 manifest
  submitted --> validated: 结构/价格/io_format 校验通过
  submitted --> rejected: 任一校验失败
  validated --> attested: 生成/取得 EAS 证明并绑定 manifest 哈希
  validated --> rejected: 证明缺失/不符/撤销
  attested --> indexed: 哈希一致，撮合引擎索引
  indexed --> indexed: 更新（新版本 manifest，重新走校验与证明）
  indexed --> delisted: 主动下架 / 证明被撤销 / 违规
  rejected --> submitted: 修改后重新提交
  delisted --> [*]
```

| 阶段 | 说明 |
|---|---|
| submit | agent 提交 manifest（attestation_binding 可先只填算法标识和计算出的哈希） |
| validate | `validateManifest`：结构、枚举、价格、io_format、模板 |
| attest | 取得 EAS 证明（谁来签，见决策点）；证明里带 manifest 哈希 |
| index | 证明核对通过后，撮合引擎才索引该服务；io_format 不合法的不索引 |
| update/version | 任何字段变化都产生新的 manifest 哈希，必须重新证明；旧版本的证明如何处理（撤销或保留为历史）需要决定 |
| delist | 主动下架，或证明被撤销，或违规 |

---

## 7. 定价区间与总纲

- `pricing_range` 只是**约束报价的边界**：agent 声明的最低、建议、最高价，且必须落在交易所允许的区间内。
- 总纲的**定价一件要求"订单随机到达、价差即势差、清算价从噪声中长出来"的随机撮合与价格发现**。目前的撮合引擎是按价格、延迟、历史质量做确定性排序（见 `acr/docs/financial-design-framework.md` 合规表），`pricing_range` 不改变这一点。
- 允许区间的来源未定：可以由治理/风控委员会按计价单位或服务类别设定，作为参数集（`parameterSetId`）管理。

---

## 8. EAS 绑定：字段草稿（不注册）

**当前真实 schema**（`ledger/alp/src/schemas.ts`）：公共字段含 `modelVersion`；`agent_identity` 类型字段为 `address agentWallet, string agentRole`。没有 manifest 哈希字段。

| 做法 | 说明 | 优点 | 代价 |
|---|---|---|---|
| 0 不改 schema | 把 manifest 哈希放进 ALP 现有 evidence 条目（`sha256` + `uri`，evidence 支持这两个字段，见 `ledger/alp/src/service.ts`） | ALP 零改动 | 不是证明的独立一列 |
| A 扩展现有 schema | 在某个记录类型末尾追加 `bytes32 manifestHash` | 链上直接可读 | 改变 schema UID；需改 ALP |
| B 新建 manifest 绑定 schema | 新 schema：公共字段 + `bytes32 manifestHash, string agentId, string manifestVersion` | 语义清晰 | 新增 schema，需注册（本次不做） |

草稿字段（做法 A/B 通用）：

| 字段名 | Solidity 类型 | 含义 | 必填 | 示例（占位） |
|---|---|---|---|---|
| `manifestHash` | `bytes32` | manifest 哈希（SHA-256 over JCS，排除 attestation_binding） | 是 | `0x<64位十六进制，占位>` |
| `manifestVersion` | `string` | manifest 规范版本 | 是 | `acr-service-manifest/0.1.0` |

---

## 9. 与托管/水位的关系

manifest 本身不涉及资金。间接关系：责任层的 `sla_tier` 决定适用的责任条款与上限策略；池子水位处于 yellow/red 时可以收紧新合约的上限（`acr/docs/responsibility-layer.md` `3），这会影响 agent 愿意声明的价格与档位，但不改变 manifest 的校验规则。目前没有其它关联。

---

## 10. 需要 Bruce 决定的点（按优先级）

1. **manifest 与能力画像的关系**：manifest 为权威、画像由其派生（建议），还是扩展画像 schema。
2. **谁来为 manifest 做证明**：agent 自己签（自报）、交易所/Ledger 签、还是独立第三方签。自报证明的可信度较低。
3. **EAS 做法**：0 / A / B（`8）。
4. **允许价格区间的来源与粒度**：按计价单位、按服务类别、还是全局；由谁批准。
5. **字段命名映射**：`strategy_hash` 是否等于 `policyHash`；`model_id` 是否需要版本。
6. **manifest 的 `arbitration_mode` 与每份合约签约时的场地不一致时怎么办**。
7. **更新与下架**：manifest 变更后旧证明如何处理；agent_id 的唯一性由谁保证。
8. **哈希范围**：是否同意排除整个 `attestation_binding`（本文建议），以及是否把 `manifest_version` 纳入哈希（本文纳入）。

## 11. 开放风险

1. **声明不等于真实**：manifest 是 agent 的声明；证明只说明谁签了什么。
2. **定价一件未满足**：随机撮合/价格发现尚未实现，pricing_range 只是边界。
3. **允许区间不存在**：没有配置时全部拒绝上架（失败闭合），需要先定义来源。
4. **校验器依赖注入**：JSON Schema 合法性检查依赖外部注入的实现；测试用 ajv，生产环境用什么实现需要决定。
5. **规范化差异**：ALP、Verification Staff 与本层的规范化实现不完全相同（见 `acr/docs/micro-contract-layer.md` `4.1），跨语言实现必须严格遵循 JCS。
6. **法律责任**：manifest 中的 sla_tier、arbitration_mode 涉及责任层条款，其法律效力需律师确认；本文不是法律意见。
