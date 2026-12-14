# Agent 生态金融设计四件套 / Agent Exchange 金融设计总纲

状态：**永久性项目准则（Bruce 制定）。** 适用于 `acr/` 下的所有设计文档及其后续迭代。

## 四件套

1. **定价（Pricing）**：exchange 撮合引擎发现 agent 服务的市场价，订单到达是随机的，价差即势差，清算价从噪声中长出来。没有随机撮合、确定性定价就只是目录，不是市场。
2. **清算（Clearing）**：微合约加 EAS 哈希绑定。每次调用前签微合约，attestation 与合约哈希绑定校验，结算模块只认带有效哈希的流水。法律层和链上层是同一份东西的两面。
3. **托管（Custody）**：UBI 托底资金池由独立 GP（第三方托管方）管理，大厂只能当 LP 不能当 GP，权限隔离。池子设最低水位和触发补仓机制。种子资金三种方案：大厂 LP 认购 / 协议费自动沉淀 / 外部锚点买家预付。
4. **责任（Responsibility）**：散户走 EULA 免责模板，机构走可谈判 SLA。赔偿上限按单次调用金额的倍数或月累计定；争议仲裁链上或链下（每份合约签约时二选一）；agent 自主决策损失的责任归属规则要可执行，解决开发者/部署方/模型提供方三方踢皮球。

## 硬规则

**总纲硬规则**：四件套齐全才算金融，缺一件只是记账。设计文档任何后续迭代都不得违反这个总纲。

**工程硬规则**：不下单、不转账、不提现；代码用功能分支不合并 main；报告先说结论再列拍板点。

## 合规对照表

状态含义：**implemented** = 有可运行代码与测试；**designed** = 有设计文档/接口，但没有接入真实流程或没有实现；**missing** = 没有。路径均已在本机核实存在。

| 件套 | 相关文件（已核实路径） | 状态 | 说明 |
|---|---|---|---|
| 1 定价 | `acr/src/price-matcher.ts`、`acr/src/functional-matcher.ts`、`acr/src/semantic-matcher.ts`、`acr/interfaces/matching.ts`、`acr/benchmark-results.md`（未提交） | **designed / 部分 implemented** | 两层/三层撮合引擎与评分已实现并有测试，但它是对候选服务按价格、延迟、历史质量**确定性排序**；总纲要求的"订单随机到达、价差即势差、清算价从噪声中长出来"的**随机撮合/价格发现机制尚未实现**。所以按总纲口径，定价目前更接近"目录 + 排序"，不是完整的市场。 |
| 2 清算 | `acr/docs/micro-contract-layer.md`、`acr/interfaces/contract.ts`、`acr/src/contract-hash.ts`、`acr/src/settlement-gate.ts`、`acr/schemas/micro-contract-template.schema.json`、`acr/src/eas-verifier.ts`、`acr/src/ledger-publisher.ts` | **designed** | 规范化+哈希、结算门（纯函数）已实现并有测试；但没有接入 `ledger-publisher.ts`，EAS 扩展列只是草稿，未在链上注册，"结算只认带有效哈希的流水"尚未在真实流程中强制。 |
| 3 托管 | `acr/docs/custody-layer.md`、`acr/interfaces/custody.ts`、`acr/src/water-level.ts` | **designed** | 只有设计、类型与水位分级纯函数；没有托管方、多签、资金池实现，没有资金流动。 |
| 4 责任 | `acr/docs/responsibility-layer.md`、`acr/interfaces/responsibility.ts`、`acr/src/liability-cap.ts`、`acr/src/liability-attribution.ts` | **designed** | 只有设计、类型与上限/归属纯函数；没有争议流程、EULA/SLA 文本、仲裁接入。 |
| 上架规范（横跨四件套的入口） | `acr/docs/service-manifest-spec.md`、`acr/schemas/service-manifest.schema.json`、`acr/interfaces/manifest.ts`、`acr/src/manifest-validator.ts` | **designed**（校验器为纯函数并有测试） | Service Manifest 注册格式：声明能力、io_format、pricing_range、sla_tier、contract_template_choice、arbitration_mode、attestation_binding。pricing_range 只约束报价边界，不等于总纲定价一件要求的随机撮合价格发现；"定价引擎允许区间"尚不存在，作为参数/接口定义。 |

**结论**：按"四件套齐全才算金融"的口径，目前四件都**没有完全落地**：定价有引擎但缺随机撮合；清算、托管、责任处于设计阶段。

## 相关规范

- Service Manifest 注册格式规范：[acr/docs/service-manifest-spec.md](service-manifest-spec.md)
