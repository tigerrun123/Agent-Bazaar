> **总纲提示：** 本设计必须遵守 `acr/docs/financial-design-framework.md`（Agent 生态金融设计四件套 / Agent Exchange 金融设计总纲）。

# ACR 微合约法律层（micro-contract layer）设计稿 v0.1

状态：**供 Bruce 评审的设计，不是实现，不是法律意见。** 分支 `micro-contract-layer`（基于 `capital-loop-design` 的 `232c408`）。EAS schema 只有**字段定义草稿**，没有在任何链上注册，没有网络写入。

配套文件：`acr/interfaces/contract.ts`（只有类型）、`acr/schemas/micro-contract-template.schema.json` + `micro-contract-template.example.json`、`acr/src/contract-hash.ts`、`acr/src/settlement-gate.ts`（纯函数，零 I/O）及对应测试。

---

## 0. 结论先行

1. **你要的结构成立：交易（撮合）→ 清算（合约确认义务）→ 交割（结算入账）三段独立、用哈希串死。** 撮合已有；合约层、结算门是新设计。串联键是 `jobId` 和 `contractHash`：没有匹配的合约哈希，Ledger 不入账。
2. **哈希选 SHA-256，规范化选 RFC 8785（JCS）。** 理由是实打实的：ALP 和 Verification Staff 现有哈希都是 SHA-256；Node 自带的 `sha3-256` 不是以太坊的 keccak256（填充不同），选 keccak 要新增依赖；SHA-256 的摘要恰好等于 IPFS CIDv1（raw 编码、单块）的 multihash 摘要，所以合约哈希可以直接当内容地址。签名方案内部用什么哈希（EIP-712 内部是 keccak）与此无关，因为签名的消息里装的就是这个 SHA-256 哈希。
3. **已验证存在 vs 新提议（请特别注意）**：
   - **`HASH_MISMATCH` 确实存在**：`/workspace/verification-staff/verifier/reason_codes.py` 第 16 行。但它的含义是"生产输出的 output_hash 与规范化哈希不符"，**不是合约哈希**。我沿用这个名字，范围扩到合约哈希，并写明差别。
   - **`CONTRACT_MISSING` 本地不存在**，是新提议。Verification Staff 的全部原因码只有 8 个：OK、FORMAT_INVALID、HASH_MISMATCH、CONTENT_UNFAITHFUL、SNAPSHOT_UNAVAILABLE、ANCHOR_UNAVAILABLE、JUDGE_UNAVAILABLE、CHECK_NOT_RUN。除 HASH_MISMATCH/OK/CHECK_NOT_RUN 的语义可直接复用外，本文所有合约原因码都是新提议。
   - ALP 的 `verification` schema 里**没有原因码字段**（只有 passed、criteriaHash、method、confidenceBps、independent）。Ledger Staff 的 `ledger.verification_results` 只有 pass/fail 枚举 + `details jsonb`，原因码只能放 details。
4. **一个必须先决定的冲突：x402 "exact" 是先付款后交付**（`acr/ARCHITECTURE.md` `2、`mcp/src/payment.ts`），而你要的付款触发条件是"验收后"。所以合约必须声明付款模式：先付后退 / 托管验收后放款 / 先交付后付款。**acr/ 里没有托管组件**，这是决策点 DM2。
5. **EAS 扩展列会改变 schema UID。** ALP 的 UID 由 schema 字符串+resolver+revocable 决定（`eas-adapter.ts` 的 `SchemaRegistry.getSchemaUID`），加列等于新 schema。好消息：ALP 的 economic schema 在真实 Base Sepolia 上尚未注册（`ledger/alp/ARCHITECTURE.md` 第 74 行，2026-12-03 查询），现在改迁移成本最低。要改的是 ALP 代码（不在 acr/ 内），本次没动。
6. **法律可执行性是开放问题。** AI agent 不是法律主体；合约最终约束谁（owner？）、哪个法域、仲裁方是谁，都没有答案。本设计提供的是"可证明的协议证据 + 付款门禁"，**不保证法院会执行**。
7. **新增代码的验证结果**见 `12。需要你决定的事见 `10（12 项，其中 DM1–DM4 优先）。

---

## 1. 已验证存在 vs 新提议

| 事物 | 状态 | 证据（本机文件） |
|---|---|---|
| ALP 的 7 类 EAS schema（含 economic） | **存在** | `ledger/alp/src/schemas.ts`：公共 12 字段 + 类型字段；economic = `string category,uint8 valuationKind,int256 amountE18,string currency,bytes32 journalEntryRef` |
| ALP 适配器的读/写函数 | **存在** | `ledger/alp/src/eas-adapter.ts`：`schemaUid`、`ensureSchemas`（注册）、`attest`、`readAttestation`（只读）、`readFromIndexer` |
| ALP evidence 条目可带 `uri` 和 `sha256`（0x+64 位小写 hex） | **存在** | `ledger/alp/src/service.ts` 第 15–23 行 |
| ALP 的错误码（含 EVIDENCE_REQUIRED、UNBALANCED、SHARED_WALLET、SELF_ASSESSMENT 等） | **存在**，但**没有任何合约/哈希类错误码** | `ledger/alp/src/service.ts` 中的 ToolError |
| ALP 注册 agent 的钱包只接受 EVM 地址（`^0x[0-9a-fA-F]{40}$`） | **存在** | `service.ts` 的 register_agent 输入；ALP **不登记 Solana 地址** |
| Verification Staff 原因码 enum（8 个） | **存在** | `/workspace/verification-staff/verifier/reason_codes.py` |
| `HASH_MISMATCH` | **存在**，含义是 output_hash 对规范化哈希 | 同上第 16 行；用法见 `verifier/checks.py` 的 `check_hash_anchor`，测试 `tests/test_verifier.py` |
| Verification Staff 的规范化与哈希 | **存在**：Python `json.dumps(sort_keys, separators, ensure_ascii=False)` + SHA-256 | `verifier/hashing.py`。**不是 RFC 8785**（见 `4.1 的差异） |
| Verification Staff 的校验顺序与失败闭合 | **存在**：format→snapshot→hash_anchor→judge，未执行记 CHECK_NOT_RUN | `verifier/engine.py`、README |
| Verification Staff → Ledger 交接 | **存在**：向 `ledger/outbox.jsonl` 追加 verdict JSON 行 | `verifier/ledger.py` |
| `CONTRACT_MISSING` | **不存在，新提议** | grep 全 /workspace 无命中 |
| 合约相关的 Verification Staff 检查 | **不存在，新提议** | Verification Staff 只校验"生产输出"信封（`schema/production_output.schema.json`） |
| 合约哈希列 / 微合约 schema | **不存在，新提议（仅草稿）** | — |
| 服务类别分类 | **不存在**：`CapabilityType = string`（自由文本），只有 `pricing.unit` 五种单位 | `acr/interfaces/matching.ts` 第 28、60–90 行 |
| 撮合引擎、EAS 只读校验、Ledger 发布器 | **存在（未改）** | `acr/src/price-matcher.ts`、`eas-verifier.ts`、`ledger-publisher.ts` |
| ALP `readAttestation` 不返回 expirationTime | **存在的限制** | `acr/ARCHITECTURE.md` 第 95 行；所以"过期"必须由合约自己的窗口判断，不能靠 EAS 过期时间 |

---

## 2. 三段式分层：交易 / 清算 / 交割

```mermaid
flowchart LR
  subgraph TRADE["交易 trade（已有）"]
    M["TwoLayerMatchingEngine<br/>撮合 + 报价 quoteId"]
    Q["quote_accepted<br/>hypothetical 记账（已有）"]
  end
  subgraph CLEAR["清算 clearing（新）"]
    T["模板库<br/>IContractTemplateRegistry"]
    F["IContractFactory<br/>生成合约实例 + contractHash"]
    S["双方签名<br/>EIP-712 / ed25519"]
    L["交付通知 → 验收通知<br/>状态机"]
    G["结算门 ISettlementGate<br/>12 项检查，失败闭合"]
  end
  subgraph DELIVER["交割 delivery（已有 + 新门禁）"]
    X["付款（x402 / 托管）"]
    A["EAS attestation<br/>含 contractHash 列"]
    B["LedgerWebhookPublisher<br/>settlement_recorded → ALP 复式分录"]
  end
  M --> Q
  M --> T --> F --> S --> L --> G
  G -- "allowed" --> B
  G -. "任一项失败：不入账<br/>原因码回写" .-> L
  X --> A --> G
  S -. "合约文本 + 哈希" .-> ST[("内容寻址存储<br/>IPFS / 本地 CAS")]
  A -. "contractHash 对账" .-> ST
```

**证券交易所类比（并说明哪里不像）**

| 交易所环节 | 本系统对应 | 谁来做 | "法律牙齿"在哪 |
|---|---|---|---|
| 交易 trade | 撮合 + 报价（`PriceMatchResult`、`quoteId`） | 已有 | 只产生"意向"，没有约束力 |
| 清算 clearing | **微合约**：把撮合结果固化成条款，双方签名，随后用交付/验收通知推进状态；结算门检查"义务是否已满足" | 新 | 双方对同一哈希的签名 = 条款证据；验收/拒绝通知 = 履约证据 |
| 交割 delivery / settlement | 付款 + attestation + Ledger 入账（DvP 的"付款对交付"） | 已有 + 门禁 | **没有匹配的合约哈希，Ledger 不入账**：付款不再单独构成"成交" |

**不像的地方（重要）**：真实交易所有中央对手方（CCP）承接违约、有保证金和违约基金。本设计**没有任何担保机制**，合约只提供证据和入账门禁，不保证对方一定履约，也不保证赔付。违约后只能走合约条款里的退款/记录，是否能追偿取决于法律层（见开放风险）。

**数据流（一次成功调用）**
1. 撮合出 `RankedCandidate` + `quoteId` + `effectivePriceUsdc` → 组装 `MatchedDeal`。若模板库对该服务返回 `null`，该撮合**不得进入结算**。
2. `IContractFactory.createFromMatch` → 渲染合约文本，得到 `ContractBody`，算出 `contractHash`，状态 `drafted`，同时发 `quote_accepted`（hypothetical，不受门禁）。
3. 双方各自用自己的钱包对 `contractHash` 签名（密钥不进本层）→ `signed_both`。
4. 卖方签交付通知（含输出哈希）→ `delivered`；买方签验收通知 → `accepted`（或按条款超时视为验收）。
5. 付款发生、attestation 生成（含 `contractHash` 列）；结算门读取事实（存储、链上、签名校验结果）→ 全部 OK 才放行 `settlement_recorded` 入账。
6. 入账后状态 `settled`。

---

## 3. 合约模板库

**每个服务类别一份模板。** ACR 目前没有类别分类（见 `1），所以我按"交付形态/计价单位"提议 4 类，**分类体系本身是决策点 DM7**：

| 类别（提议） | 对应 `pricing.unit` | 与基线模板（async_task）的差异 |
|---|---|---|
| `async_task` | per_task | 基线：交付通知 + 验收窗口 + 验收超时处理 |
| `instant_call` | per_request | 同步 HTTP 返回即交付；验收可用 `auto_schema_check`（按输出格式自动校验）；窗口远短 |
| `metered_usage` | per_minute、per_1k_tokens | 分段计量；每个计量期一次交付/验收；需要用量证明（`TokenUsage` 在 `capital.ts` 已有，但属自报） |
| `data_transfer` | per_mb | 交付证明用内容哈希；验收 = 哈希匹配 + 大小范围 |

**条款结构**（类型 `MicroContractTemplate`，JSON Schema 见 `acr/schemas/micro-contract-template.schema.json`，已用 ajv strict 验证）

| 条款 | 字段 | 要点 |
|---|---|---|
| 付款触发 | `paymentTrigger`：事件固定为 `delivery_accepted`；`mode`；`settleWithin` | `mode` 三选一（见 `0 第 4 点）；`settleWithin` = 验收后多久内必须入账 |
| 交付 | `delivery`：`deliverWithin`、`proofKind`（output_hash / http_response_hash / callback_receipt）、通知由卖方签 | 时间窗口从 `signed_both` 起算 |
| 验收 | `acceptance`：`mode`、`acceptWithin`、`onTimeout`（deem_accepted / escalate_to_dispute）、`criteriaSource` | 验收标准的哈希写进合约正文（`acceptanceCriteriaHash`），避免"事后随意" |
| 双方签名 | `signatures`：必须 buyer+seller、`signWithin`、接受的签名方案 | 单方签名不构成合约 |
| 违约处理 | `breach`：卖方不交付、不合格、买方不响应、买方不付款各一条补救 | 比例类参数用 bps（0–10000），不是浮点 |
| 争议 | `dispute`：`openWithin`、`resolver`（none / verification_staff_advisory / human_arbitrator）、`governingLaw` | 法域默认 `UNDECIDED`，需要法律意见才能填 |

**所有数值都是参数。** 模板有 `approval.status: placeholder | approved`；`approved` 必须带 `parameterSetId / approvedBy / approvedAt`（schema 强制）。示例模板里的 3600、5000 等**全部是占位符**，示例的标题和 note 都写明 EXAMPLE / PLACEHOLDER。

---

## 4. 合约实例：规范化、哈希、签名（只设计，不处理密钥）

### 4.1 规范化与哈希

- **规范化：RFC 8785 JCS**，输入限定为 I-JSON，且**合约正文不允许浮点**（金额一律十进制字符串，时间 ISO 字符串，时长整数秒；`canonicalizeJcs(..., {integersOnly:true})` 会拒绝浮点和超出安全范围的整数）。
- **哈希：`contractHash = sha256(JCS(body))`**，输出 `0x + 64 位小写 hex`（与 ALP `sha256Hex` 的格式一致）。**签名和生命周期历史不在 body 里**（签名签的是哈希，不能循环包含）。
- 为什么 SHA-256 而不是 keccak256：见 `0 第 2 点。再补一条：EAS/EVM 侧 `bytes32` 只是容器，不要求 keccak。
- **三套规范化并存，必须统一**（已核实）：
  - ALP `canonicalJson`（`ledger/alp/src/canonical.ts`）：键排序后 `JSON.stringify`，对 Date/BigInt/undefined 有自定义处理；对普通 JSON 应与 JCS 一致（我没有逐项对照测试），但**不是声明为 JCS 的实现**。
  - Verification Staff `canonical_dumps`（Python `sort_keys`）：键按 Unicode 码点排序，而 JCS 按 UTF-16 码元排序，**含非 BMP 字符（如 emoji）的键顺序会不同**；浮点格式化也不保证与 ECMAScript 一致（例如 Python 把 0.000001 写成 1e-06，ECMAScript/JCS 写成 0.000001）。
  - 本层 `canonicalizeJcs`：已用 RFC 8785 `3.2.4 的字节序列和附录 B 的数字样例做测试（见 `12）。
  - 结论：合约正文只用字符串/整数/布尔/null，可以规避多数分歧；但 Verification Staff 将来若校验合约哈希，必须用同一套 JCS 实现。

### 4.2 签名方案选项（只列选项，不选 owner 的密钥托管方案）

| | EIP-712（Base 侧） | ed25519（Solana 侧） |
|---|---|---|
| 签的内容 | 类型化数据 `MicroContract{contractHash, contractSpec, jobId, role, validUntil}`，domain = {name:"ACR MicroContract", version:"1", chainId ∈ {84532, 31337}}；合约钱包用 EIP-1271 | UTF-8 文本，固定前缀 `ACR-MICROCONTRACT-V1` + spec + hash + jobId + role + validUntil |
| 防重放/串用 | domain 含 chainId；消息含 jobId、role、validUntil | 固定前缀把它与交易/其它消息区分开；签名代理必须自己拼消息，不接受调用方给的任意字节 |
| 与结算的绑定 | 绑定 Base 侧身份（ALP 登记的钱包是 EVM 地址） | **绑定付款方/收款方本身**（x402 的 payTo 是 Solana 地址），结算门可核对 `terms.price.payTo` |
| 现状缺口 | 无 | `wallet-policy.ts` 的 `PERMITTED_ACTIONS` 只有 x402_pay、hire_agent、quote、attest，**没有"签合约"动作**；任意消息签名在设计上被排除，需要新增一个**限定前缀**的 `sign_contract` 动作，这是钱包策略的改动，本次没做 |

验证 EIP-712 的哈希公式和 domain 结构我查了官方 EIP 文本（https://eips.ethereum.org/EIPS/eip-712 ，`hashStruct = keccak256(typeHash ‖ encodeData)`、`EIP712Domain`）；EIP-1271 见 https://eips.ethereum.org/EIPS/eip-1271 （`isValidSignature`）。Solana 侧"链下消息签名"的具体格式标准**没有核实**，上表第二列是设计意图，落地前要查。

**推荐**：以 ed25519-solana 为主（它与资金流同一把钥匙，抗"签名人≠收款人"），EIP-712 作为可选第二方案；两者都在模板 `acceptedSchemes` 里声明。这是 DM5。

---

## 5. 合约实例生命周期（状态机）

```mermaid
stateDiagram-v2
  [*] --> drafted: createFromMatch
  drafted --> signed_buyer: 买方签名
  drafted --> signed_seller: 卖方签名
  drafted --> expired: offerValidUntil 到期
  signed_buyer --> signed_both: 卖方签名
  signed_seller --> signed_both: 买方签名
  signed_buyer --> expired
  signed_seller --> expired
  signed_both --> delivered: 卖方签交付通知
  signed_both --> defaulted: deliverWithin 到期（卖方未交付）
  delivered --> accepted: 买方签验收 / 超时视为验收
  delivered --> disputed: 买方签拒绝 / 超时升级争议
  accepted --> settled: 结算门通过并入账
  accepted --> defaulted: 买方不付款（pay_after_acceptance）
  disputed --> settled: 争议裁决（机制未定）
  defaulted --> settled: 退款/罚则入账
  expired --> settled: 已付款时的退款入账
  settled --> [*]
```

对应数值码（`contractStatus uint8`）：drafted 0，signed_buyer 1，signed_seller 2，signed_both 3，delivered 4，accepted 5，disputed 6，expired 7，defaulted 8，settled 9。

| 迁移 | 触发 | 签名方 | 窗口（参数） |
|---|---|---|---|
| drafted→signed_* →signed_both | 签名 | 各自 | `offerValidUntil`（= `signWithin`）；到期未双签 → expired |
| signed_both→delivered | 交付通知 | 卖方 | `deliverWithin`；超时 → defaulted |
| delivered→accepted | 验收通知；或超时且 `onTimeout = deem_accepted` | 买方（超时无签名，记 `derivedFrom: acceptance_timeout`） | `acceptWithin` |
| delivered→disputed | 拒绝/争议通知；或超时且 `escalate_to_dispute` | 买方 | `openWithin` |
| accepted→settled | 结算门全部通过 | — | `settleWithin` |
| disputed→settled | 裁决 | 裁决方 | **机制未定**：`resolver: none` 时争议一直阻塞结算（DM3） |

**时间可信度的限制**：状态历史里的时间戳来自当事人签署的通知，不是链上时间。结算门以这些时间做窗口判断，所以存在"时间由谁证明"的风险（见 `11）。

---

## 6. EAS schema 字段草稿（只有草稿，不注册）

**当前真实 schema（`ledger/alp/src/schemas.ts`，版本 `alp-1.0`）= 公共 12 字段 + economic 5 字段 = 17 字段**：

```
bytes32 alpRecordId, string agentId, bytes32 eventIdHash, uint64 eventTime, uint8 recordType,
bytes32 relatedRecordId, bytes32 evidenceHash, bytes32 recordHash, string attesterAgentId,
string schemaVersion, string modelVersion, uint8 status,
string category, uint8 valuationKind, int256 amountE18, string currency, bytes32 journalEntryRef
```
选项：无 resolver、可撤销（`SCHEMA_RESOLVER` = 零地址，`SCHEMA_REVOCABLE` = true）。economic 的当前 UID 见 `ARCHITECTURE.md` 第 81 行（确定性值，真实 Base Sepolia 尚未注册）。

**草稿：在 economic 末尾追加 4 列（版本 `alp-1.1`，共 21 字段）**

| 字段名 | Solidity 类型 | 含义 | 必填 | 示例（占位） |
|---|---|---|---|---|
| `contractHash` | `bytes32` | 微合约哈希 = SHA-256(JCS(body))；零值 = 无合约 | 是（real 事件） | `0x<64位十六进制，占位>` |
| `contractSpec` | `string` | 规范化+哈希+正文布局的版本标识，便于日后换算法 | 是 | `acr-mc/0.1.0+jcs-sha256` |
| `contractUri` | `string` | 全文位置，如 `ipfs://<CID>`；私有存储时为空串 | 否（可空串） | `ipfs://<CID 占位>` 或 空 |
| `contractStatus` | `uint8` | 写 attestation 时合约所处状态码（见 `5） | 是 | `5`（accepted） |

类型 `ContractEasExtensionField` / `ContractEasExtension` 见 `contract.ts`。

**三种落地路径**

| 路径 | 做法 | 优点 | 代价 |
|---|---|---|---|
| **0 不改 schema** | 把合约放进 ALP 现有 evidence 条目：`{kind:"acr.micro_contract", sha256:"0x…", uri:"ipfs://…"}`；链上已有的 `evidenceHash` 承诺了它 | 立刻可用，ALP 零改动 | 哈希不是 attestation 的独立一列，结算门要回读 ALP 记录而不是只读链上 |
| **A 扩展 economic（你的要求）** | 追加上面 4 列，版本 alp-1.1 | 链上一次读取就能对账；买卖双方记录都带同一个哈希 | 改 ALP（`schemas.ts` 的 `TYPE_FIELDS`/`ALP_SCHEMA_VERSION`、重新注册、重跑演练）；**新 UID**，旧 UID 的 attestation 用新解码器读不出；每条 attestation 数据变大，**gas 变化未测**（ALP 实测的 0.65–0.82M gas 只针对旧 schema，`ledger/alp/REPORT.md` 第 153 行） |
| **B 独立 `contract` 记录类型** | 新增第 8 种记录类型，economic 通过 `refUID` 指向它 | 合约自己的生命周期可单独 attestation；一份合约一条 | 改 ALP 的记录类型枚举与数据库枚举；每单多一条链上交易（与 capital-loop 的批量承诺决策 D1 相互影响） |

**推荐**：先走 0（今天就能把哈希放进账里并让结算门工作），同时决定是否值得做 A；A 要趁 economic schema 尚未在真实 Base Sepolia 注册时做。若采用 capital-loop 的 Merkle 批量承诺，这 4 列放在批量叶子的记录里，而不是每条 attestation 的列里。（DM4、DM11）

**ACR 侧的只读校验要补的东西（提议，未改 `eas-verifier.ts`）**：现有 `EasVerificationResult` 没有"合约哈希匹配"字段，`recordHash` 比对的是 ALP 的 recordHash，不是 contractHash。结算门因此把"从 attestation 解码出的扩展列"作为独立事实（`AttestationFacts.extension`）传入，而不是改动已有校验器。

---

## 7. 结算门规则与原因码

**门的位置**：`IGatedLedgerPublisher`（包住 `ILedgerWebhookPublisher`）只对 `settlement_recorded`、`refund_recorded` 起作用；`quote_accepted`（hypothetical）原样放行，因为它在合约双签之前发出。**不使用门时 `ledger-publisher.ts` 行为完全不变**（本次没改它）。

**检查按顺序执行，全部执行且全部 OK 才放行；某项因上游事实不可信而没法执行，记 `CHECK_NOT_RUN`（与 Verification Staff 同一条失败闭合规则）。** 实现：`acr/src/settlement-gate.ts` 的 `evaluateSettlementGate`。

| # | 检查 | 失败条件 | 原因码 | 可重试 | 码的来源 |
|---|---|---|---|---|---|
| 1 | attestation | 不存在 | `ATTESTATION_NOT_FOUND` | 是 | 新 |
| 1 | | 已撤销（标志或只读校验状态 revoked） | `ATTESTATION_REVOKED` | 否 | 新 |
| 1 | | 只读校验状态不是 verified（含 expired、schema_mismatch、reader_unavailable 等，未提供状态也算） | `ATTESTATION_UNVERIFIED` | 否 | 新 |
| 2 | contract_reference | attestation 没有合约哈希（列缺失或全零） | **`CONTRACT_MISSING`** | 否 | **新** |
| 3 | spec | 规范版本不被支持，或 attestation 与存储的版本不一致 | `CONTRACT_SPEC_UNSUPPORTED` | 否 | 新 |
| 4 | text_available | 存储取不回字节 | `CONTRACT_TEXT_UNAVAILABLE` | 是 | 新（角色对应 Verification Staff 的 ANCHOR_UNAVAILABLE） |
| 4 | | 存储明确没有该哈希对应的合约 | `CONTRACT_MISSING` | 否 | 新 |
| 5 | hash | 重算哈希 ≠ attestation 声明的哈希，或实例自带哈希 ≠ 声明哈希 | **`HASH_MISMATCH`** | 否 | **已存在的码名**（Verification Staff），范围扩到合约哈希 |
| 6 | format | 字节不是合法的规范 JSON/合约结构 | `CONTRACT_FORMAT_INVALID` | 否 | 新 |
| 7 | parties | jobId、买方、卖方与结算不符 | `PARTIES_MISMATCH` | 否 | 新 |
| 8 | terms | 币种不符；付款金额 ≠ 约定价；退款 > 约定价；合约写了收款地址而结算没给或不一致 | `TERMS_MISMATCH` | 否 | 新 |
| 9 | signatures | 缺任一方签名（单方签名） | `SIGNATURE_INCOMPLETE` | 否 | 新 |
| 9 | | 签名无效/未验证，或签的是另一个哈希 | `SIGNATURE_INVALID` | 否 | 新 |
| 9 | | 签名者不是该 agent 登记的钱包 | `SIGNER_NOT_PARTY` | 否 | 新 |
| 10 | state | 付款：状态不是 accepted（delivered→`DELIVERY_NOT_ACCEPTED`；disputed→`DISPUTE_OPEN`；expired→`WINDOW_EXPIRED`；settled→`CONTRACT_ALREADY_SETTLED`；其余→`STATE_NOT_SETTLEABLE`） | 如左 | 否 | 新 |
| 10 | | accepted 但没有买方签名的验收通知，也不满足"超时视为验收"条款 | `DELIVERY_NOT_ACCEPTED` | 否 | 新 |
| 10 | | 退款：只允许 defaulted 或 expired；disputed 阻塞（无裁决机制） | `DISPUTE_OPEN` / `STATE_NOT_SETTLEABLE` | 否 | 新 |
| 11 | window | 第二个签名晚于 `offerValidUntil`；交付晚于 `deliverWithin`；入账晚于验收后 `settleWithin` | `WINDOW_EXPIRED` | 否 | 新 |
| 11 | | 结算发生在双签之前；或"验收后放款"类模式下付款早于验收；或时间缺失/无法解析（失败闭合） | `WINDOW_NOT_OPEN` | 否 | 新 |
| 12 | uniqueness | 该合约哈希已入账 | `CONTRACT_ALREADY_SETTLED` | 否 | 新 |
| — | 任何被跳过的检查 | 上游不可信 | `CHECK_NOT_RUN` | — | 已存在的码名（Verification Staff） |

**判定输出**：`SettlementGateDecision` = `allowed`、`primary`（第一个失败码）、`reasons`（所有失败码，按检查顺序）、`checks`（每项 ran/result/detail）、`contractHash`。时钟偏差 `clockSkewSeconds` 是**必须传入的参数，没有默认值**。

**"没有匹配哈希的 attestation 不入账"的落地**：`createGatedLedgerPublisher` 在门不放行时**不调用内部 publisher**，返回 `accepted:false` 和错误串（含原因码）；可重试类（存储暂时不可用、attestation 尚未可读、取事实失败）标 `retryable:true`。已有测试覆盖"门拒绝时内部发布器零调用"。

**原因码怎么交给 Verification Staff / Ledger**
- 本地已核实的现状：Verification Staff 只有 Python 实现，原因码是 `ReasonCode` enum，verdict 通过 `ledger/outbox.jsonl` 交接；ALP verification 没有原因码字段；Ledger 的 `verification_results.details` 是 jsonb。
- **提议（本次均未改动，因为都在 acr/ 之外）**：Verification Staff 增加一个独立的 `contract` 检查和上表原因码，规则表以 `settlement-gate.ts` 为准（同一份规则，Python 端移植）；verdict 的 `reason_code` 写入 `details.reason_code` 与 `details.contract_hash`。
- **纵深防御**：门只包住 ACR 的发布器。ALP 的 `record_economic_event` 仍允许 ledger/admin/action_agent 直接写入（`TOOL_ROLES`），所以真正的"不入账"要求 Ledger/ALP 端同样强制（例如 real 的 service_revenue/payment_made 必须带 `acr.micro_contract` 证据条目），这是 ALP 改动，列入 DM9。

---

## 8. 链上与链下的绑定：存储接口

**原则：链上存哈希，链下存全文，二者靠哈希绑定；内容寻址保证完整性，不保证可用性。**

**IPFS CID 与合约哈希的关系**（官方说明：只有 `raw` 编码且文件在**单个块**内时，multihash 才等于文件哈希；https://docs.ipfs.tech/concepts/content-addressing/ ）：
- 把 `JCS(body)` 的字节作为**一个 raw 块**存入，用 CIDv1 + sha2-256；则 CID 的摘要部分 = `contractHash`，可由哈希**直接算出 CID**（`cidV1RawFromHash`，已用空块的已知 CID 做测试），不需要任何额外映射表。
- 如果用默认的 UnixFS 分块方式存，CID 与 `contractHash` **不再相等**（带 dag-pb 包装），此时必须另存映射。所以 `ContractStorageRef.addressing` 要区分 `raw_single_block` 与 `other`。
- 单块能容纳多大的合约字节，取决于具体 IPFS 实现，**这里没有核实**；合约字节上限是一个参数，落地前查证。

**接口（`IContractStore`、`IContractHashVerifier`）**
- `put(canonicalBytes, visibility)` → `ContractStorageRef`（backend: ipfs / local_cas / https_mirror）。返回的 `contractHash` 必须等于 sha256(bytes)。
- `get(ref)` → bytes 或 null。
- 签名和通知**单独存**（`putSignatureBundle`）：它们不是被哈希的正文；用任何人可验的签名保证完整，不需要进链上哈希。
- `verifyStored(expected, ref)`：①取字节；②sha256(字节) == expected；③字节解析后再规范化，必须与字节逐字节相同（防止存了"能解析但非规范"的内容）；④若是 ipfs raw 块，CID 摘要 == expected。**永远在本地重算，不信任网关返回的内容。**
- `verifyAgainstAttestation(attestation, instance)`：attestation 的 `contractHash` == 实例的哈希。

**检索失败的处理**：取不到 ≠ 不存在。`CONTRACT_TEXT_UNAVAILABLE`（可重试）与 `CONTRACT_MISSING`（存储明确没有）分开；建议同时保留一份自己控制的 `local_cas` 副本，不要只依赖公网 IPFS 的可用性。

**隐私**：公开 IPFS 上任何人拿到 CID 都能读全文。选项：①全文只放私有 CAS，链上只有哈希，争议时再披露；②加密后上 IPFS（`encrypted_public`），密钥由双方托管（引入密钥管理）；③接受公开。合约里的 `contractId` 必须不可猜（随机），否则低熵合约可以从哈希反推。验收标准只放哈希（`acceptanceCriteriaHash`），内容不进正文。这是 DM6。

---

## 9. 与 ACR 撮合 / 资本闭环 / Ledger / Verification 的集成

- **撮合（`matching.ts`）**：`MatchedDeal` 由 `RankedCandidate`（agentId、service）、`PriceQuoteInput.quoteId`、`ScoreBreakdown.effectivePriceUsdc`、`PriceMatchResult.algorithm` 组装。合约正文记录 `quotedPriceUsdc` 与算法标识，结算时的付款额按它对账。
- **模板选择**：用 `AgentService.pricing.unit` + `capabilityTypes`（自由文本，只能做模式匹配），找不到模板 → 不结算（失败闭合）。
- **Ledger（`ledger-publisher.ts`）**：不改。**可选的后续（加法、opt-in，本次未做）**：让 `mapAcrEventToAlp` 在已有的 `acr.settlement` 证据之外追加一个 `acr.micro_contract` 证据条目（`sha256` + `uri`），ALP 的 evidence 校验已支持这两个字段。买方成本行缺口（capital-loop 文档 `0 第 3 点：buyer 侧 `payment_made` 没有成本科目）与本层独立，仍未解决。
- **EAS（`eas-verifier.ts`）**：不改。扩展列读取作为新的事实输入，见 `6 末尾。
- **资本闭环**：收入锚的 verified 桶应增加条件"结算门放行"。提议为 `AttestedCallRecord` 增加可选的合约引用（`contractHash` + 门决定）和一个 `excluded_no_contract` 类的排除原因；这是对 `capital.ts` 的加法修改，**本次没改**（避免动已提交的接口），列入后续。批量承诺（capital-loop D1）下，合约扩展列放在 Merkle 叶子里。
- **钱包策略（`wallet-policy.ts`）**：缺"签合约"动作，见 `4.2。
- **Verification Staff**：见 `7。它现在的 `judge` 是失败闭合的占位（未配置法官即 JUDGE_UNAVAILABLE），**不能充当争议裁决方**；`resolver: verification_staff_advisory` 只是预留选项。

---

## 10. 还缺的决策点（给 Bruce）

| # | 决策 | 选项 | 我的建议 |
|---|---|---|---|
| **DM1** | 谁是合约当事人、法律外壳 | agent 不是法律主体：①合约约束其 owner（需要 signer↔agent↔owner 的登记）；②只当作平台使用条款的证据；③不追求可执行，仅作入账门禁 | 先③+②，拿到法律意见前不宣称可执行 |
| **DM2** | 付款模式（x402 先付款的冲突） | 先付后退 / 托管验收后放款 / 先交付后付款 | 先付后退（不需要新组件），但需要实现退款入账（`refund_recorded` 目前无映射） |
| **DM3** | 验收超时默认、争议谁裁 | 超时视为验收 or 升级争议；裁决方 none / 人工仲裁 / Verification Staff 参考意见 | 超时升级争议；裁决先用人工，争议期间阻塞入账 |
| **DM4** | EAS 扩展方式与时机 | 路径 0 / A / B（`6） | 先 0，再决定 A；趁 economic UID 未在真实链上注册时定 |
| DM5 | 签名方案与密钥托管 | ed25519-solana 主 / EIP-712 主 / 双签 | ed25519 主；新增限定前缀的 `sign_contract` 动作；ALP 只登记 EVM 钱包，Solana 地址的"已登记"来源需要定 |
| DM6 | 存储与隐私 | 公开 IPFS / 加密上 IPFS / 私有 CAS + 链上哈希 | 私有 CAS + 哈希起步，保留 raw 单块可迁移到 IPFS |
| DM7 | 服务类别分类与首发类别 | 按交付形态（本文 4 类）/ 按业务领域 / 先只做一类 | 先只做 async_task，验证后再扩 |
| DM8 | 参数的批准人与版本管理 | 窗口、罚则 bps、时钟偏差 | 用 `ParameterRef` 记录批准人，未批准的模板标 placeholder，门不放行 placeholder 模板的真实结算（待你确认是否加这条） |
| DM9 | 门由谁执行、是否纵深防御 | ACR 门 / Verification Staff 新检查 / ALP 端强制 | 三处同一规则表；ALP 端强制最关键，因为它是最后一道账本入口 |
| DM10 | 门的适用范围与存量 | 仅 real 结算 / 也管 hypothetical；存量无合约的历史事件如何处理 | 仅 real；存量标记为"无合约"，不进收入锚 |
| DM11 | 与批量承诺的关系 | 扩展列放每条 attestation / 放 Merkle 叶子 | 叶子（与 capital-loop D1 一致） |
| DM12 | 时间的可信来源 | 当事人签署的时间戳 / 以 attestation 的链上时间为准 | 以链上 attestation 时间作为窗口判断的上界证据（需要门增加输入，未做） |

---

## 11. 开放风险

1. **法律可执行性（最大）**：agent 不是法律主体；管辖法域、可适用法律、仲裁地都没有；即便技术上证明了"双方签了同一哈希"，法院是否承认由法律决定。**本文不构成法律意见，可执行性是开放问题。**
2. **没有担保**：没有 CCP/违约基金；合约不保证对方履约，也不保证能追偿。
3. **隐私**：公开 IPFS 暴露合约全文和交易双方；低熵内容可被哈希反推；已上公网的内容无法撤回。
4. **密钥托管**：签名要用 agent 的钱包密钥；"限定前缀的 sign_contract"需要签名代理强制，且被盗的密钥可以对任意哈希签名；密钥管理方案未定（本层不接触密钥）。
5. **时间可信度**：窗口判断依赖通知里的时间戳，由当事人提供；没有链上时间锚定就可能被倒填（DM12）。
6. **合约不防刷量**：两个串通的 agent 同样可以签出一份完全有效的合约；它**不能替代**收入锚的反刷量规则（capital-loop 文档 `4）。
7. **规范化分歧**：ALP、Verification Staff、本层三套实现并存（`4.1）；跨语言移植 JCS 若不严格，会出现"看起来一样但哈希不同"。
8. **可用性与活性**：失败闭合意味着存储或链上读取不可用就无法入账；`retryable` 只缓解不消除。
9. **绕过门的写入路径**：只包住 ACR 发布器时，ALP 仍可被其它有权限的角色直接写入（DM9）。
10. **schema 变更成本**：路径 A 改变 UID、需改 ALP、需重做演练，gas 变化未测。
11. **未核实项**：Solana 链下消息签名格式；IPFS 单块大小上限；EAS 扩展 schema 的实际 gas；Verification Staff 的 Python 端移植。上表凡写"提议/未做"的都没有验证实现。
12. **模板与参数未批准**：示例模板里的所有数值是占位符。

---

## 12. 本次的验证结果与"没有做"的事

- 新增并通过的测试：RFC 8785 `3.2.4 字节序列、附录 B 数字样例、UTF-16 键排序、非 I-JSON 输入拒绝、SHA-256 已知向量、空块的已知 CIDv1；结算门 12 项检查的正反例、退款路径、重复入账、时间戳乱码不抛异常、不修改输入；门包装器"拒绝时零调用内部发布器、放行时只调用一次、quote_accepted 不查事实"；纯度守卫（`contract-hash.ts` 只引 `node:crypto`，`settlement-gate.ts` 只引类型与 `decimal.js`，无文件/网络/环境变量/时钟/随机数/密钥 API）；模板示例结构检查。
- 模板 schema 已用 ajv（`/workspace/acr-tools`，2020 草案，strict 模式）验证示例通过，并用 9 个反例（多余字段、非整数秒、零秒、非法类别、approved 无批准人、partial_refund 缺 bps、单签名、bps>10000、缺法律声明）验证被拒绝。ajv 不是 acr 的依赖，所以这一步是一次性命令，不在测试套件里。
- **没有做**：没有改任何已有代码/测试/上游文件；没有碰 `main`；没有注册任何链上 schema；没有网络写入、IPFS 上传、密钥处理、下单；没有改 ALP、Verification Staff、`ledger-publisher.ts`、`eas-verifier.ts`、`wallet-policy.ts`、`capital.ts`、`matching.ts`；`acr/benchmark-results.md` 与 `acr/scripts/benchmark.ts` 是之前未提交的文件，**没有加入提交**。
