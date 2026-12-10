import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RestrictedWalletPolicy, isDeniedAction, normalizeAction } from "../src/wallet-policy.js";
import { fixedNow, loadExampleProfile, makePolicy, SOL } from "./helpers.js";
import type { WalletActionRequest } from "../interfaces/matching.js";

const OTHER = "So11111111111111111111111111111111111111112";
const req = (over: Partial<WalletActionRequest> = {}): WalletActionRequest => ({
  agentId: "agent-1",
  action: "x402_pay",
  payee: SOL,
  amountUsdc: "1.00",
  requestedAt: "2026-12-10T12:00:00Z",
  ...over,
});
const mk = (policyOver = {}) => new RestrictedWalletPolicy({ "agent-1": makePolicy(policyOver) }, { now: fixedNow });

describe("RestrictedWalletPolicy (read-only skeleton): allowed", () => {
  it("allows an allowlisted x402 payment within caps and reports remaining daily allowance", async () => {
    const d = await mk().evaluate(req({ amountUsdc: "1.00" }));
    assert.deepEqual(d, { allowed: true, reasons: [], remainingDailyUsdc: "24" });
  });

  it("allows hire_agent, and non-value actions (quote, attest) without amount or payee", async () => {
    const p = mk();
    assert.equal((await p.evaluate(req({ action: "hire_agent", amountUsdc: "2.50" }))).allowed, true);
    assert.equal((await p.evaluate({ agentId: "agent-1", action: "quote", requestedAt: "2026-12-10T12:00:00Z" })).allowed, true);
    assert.equal((await p.evaluate({ agentId: "agent-1", action: "attest", requestedAt: "2026-12-10T12:00:00Z" })).allowed, true);
  });

  it("works with the policy taken from the shipped example profile", async () => {
    const policy = loadExampleProfile().wallet.restrictedPolicy;
    const p = new RestrictedWalletPolicy({ "example-solana-auditor": policy }, { now: fixedNow });
    const ok = await p.evaluate(req({ agentId: "example-solana-auditor", amountUsdc: "5.00" }));
    assert.equal(ok.allowed, true); // exactly at the per-tx cap is allowed
    const over = await p.evaluate(req({ agentId: "example-solana-auditor", amountUsdc: "5.01" }));
    assert.deepEqual(over.reasons, ["per_tx_limit_exceeded"]);
  });
});

describe("RestrictedWalletPolicy: denylist (Hyperliquid-style)", () => {
  const denied = ["withdraw", "withdraw3", "withdrawFunds", "usdSend", "spotSend", "vaultTransfer", "approveAgent", "agentSendAsset", "exportKey", "export_key", "transfer", "transferSol", "approve_delegate"];
  for (const action of denied) {
    it("denies " + action, async () => {
      const d = await mk().evaluate(req({ action }));
      assert.equal(d.allowed, false);
      assert.deepEqual(d.reasons, ["action_denied_list"]);
    });
  }

  it("built-in denylist applies even when the policy's own deniedActions list is empty", async () => {
    const p = mk({ deniedActions: [] });
    for (const action of ["withdraw", "withdraw3", "transfer", "usdSend", "spotSend", "vaultTransfer", "approveAgent", "approveDelegate", "agentSendAsset", "exportKey"]) {
      assert.deepEqual((await p.evaluate(req({ action }))).reasons, ["action_denied_list"], action);
    }
  });

  it("denylist wins even if the policy (wrongly) lists the action as allowed", async () => {
    const p = mk({ allowedActions: ["x402_pay", "withdraw" as never] });
    assert.deepEqual((await p.evaluate(req({ action: "withdraw" }))).reasons, ["action_denied_list"]);
  });

  it("denies unknown actions that are not on the allowlist", async () => {
    assert.deepEqual((await mk().evaluate(req({ action: "swap" }))).reasons, ["action_not_allowed"]);
  });

  it("a policy cannot widen the globally permitted set", async () => {
    const p = mk({ allowedActions: ["x402_pay", "swap" as never] });
    assert.deepEqual((await p.evaluate(req({ action: "swap" }))).reasons, ["action_not_allowed"]);
  });

  it("denies an action that is permitted globally but not in this policy's allowedActions", async () => {
    const p = mk({ allowedActions: ["x402_pay"] });
    assert.deepEqual((await p.evaluate(req({ action: "hire_agent" }))).reasons, ["action_not_allowed"]);
  });

  it("normalizeAction / isDeniedAction handle case and separators", () => {
    assert.equal(normalizeAction("Export_Key"), "exportkey");
    assert.ok(isDeniedAction("USD-SEND"));
    assert.ok(isDeniedAction("custom_block", ["custom_block"]));
    assert.ok(!isDeniedAction("x402_pay"));
    assert.ok(!isDeniedAction("hire_agent"));
  });
});

describe("RestrictedWalletPolicy: limits, expiry, payee", () => {
  it("rejects over the per-transaction cap", async () => {
    const d = await mk().evaluate(req({ amountUsdc: "5.01" }));
    assert.deepEqual(d, { allowed: false, reasons: ["per_tx_limit_exceeded"] });
  });

  it("enforces the rolling 24h daily cap from recorded spend (cap is inclusive); evaluate() records nothing", async () => {
    const p = mk();
    await p.recordSpend("agent-1", "20.01", "2026-12-10T06:00:00Z");
    // 20.01 + 5.00 = 25.01 > 25.00
    assert.deepEqual((await p.evaluate(req({ amountUsdc: "5.00" }))).reasons, ["daily_limit_exceeded"]);
    // 20.01 + 4.99 = 25.00 == cap -> allowed, nothing remaining
    const ok = await p.evaluate(req({ amountUsdc: "4.99" }));
    assert.deepEqual(ok, { allowed: true, reasons: [], remainingDailyUsdc: "0" });
    // repeated evaluation does not consume allowance
    assert.deepEqual(await p.evaluate(req({ amountUsdc: "4.99" })), ok);
    await p.recordSpend("agent-1", "4.99", "2026-12-10T11:00:00Z");
    assert.deepEqual((await p.evaluate(req({ amountUsdc: "0.01" }))).reasons, ["daily_limit_exceeded"]);
  });

  it("spend older than 24h no longer counts", async () => {
    const p = mk();
    await p.recordSpend("agent-1", "25.00", "2026-12-09T11:59:00Z");
    assert.equal((await p.evaluate(req({ amountUsdc: "5.00" }))).allowed, true);
  });

  it("rejects an expired policy and one with an unparsable expiry", async () => {
    assert.deepEqual((await mk({ validUntil: "2026-12-10T11:00:00Z" }).evaluate(req())).reasons, ["policy_expired"]);
    assert.deepEqual((await mk({ validUntil: "not-a-date" }).evaluate(req())).reasons, ["policy_expired"]);
  });

  it("rejects a payee that is not allowlisted, a missing payee, and an empty allowlist", async () => {
    assert.deepEqual((await mk().evaluate(req({ payee: OTHER }))).reasons, ["payee_not_allowlisted"]);
    const noPayee = req();
    delete noPayee.payee;
    assert.deepEqual((await mk().evaluate(noPayee)).reasons, ["payee_not_allowlisted"]);
    assert.deepEqual((await mk({ payeeAllowlist: [] }).evaluate(req())).reasons, ["payee_not_allowlisted"]);
    const none = mk();
    const raw = (await none.getPolicy("agent-1"))!;
    assert.deepEqual(raw.payeeAllowlist, [SOL]);
  });

  it("fails closed on invalid or missing amounts", async () => {
    for (const amountUsdc of ["0", "-1", "abc", "1e3", ""]) {
      assert.deepEqual((await mk().evaluate(req({ amountUsdc }))).reasons, ["invalid_request"], "amount=" + JSON.stringify(amountUsdc));
    }
    const missing = req();
    delete missing.amountUsdc;
    assert.deepEqual((await mk().evaluate(missing)).reasons, ["invalid_request"]);
  });

  it("reports every violated rule together", async () => {
    const d = await mk({ validUntil: "2026-12-10T11:00:00Z" }).evaluate(req({ amountUsdc: "99", payee: OTHER }));
    assert.deepEqual([...d.reasons].sort(), ["daily_limit_exceeded", "payee_not_allowlisted", "per_tx_limit_exceeded", "policy_expired"]);
  });

  it("denies when the agent has no policy", async () => {
    const d = await mk().evaluate(req({ agentId: "stranger" }));
    assert.deepEqual(d, { allowed: false, reasons: ["policy_missing"] });
    assert.equal(await mk().getPolicy("stranger"), null);
  });

  it("treats mode unrestricted_not_allowed as deny-all", async () => {
    const d = await mk({ mode: "unrestricted_not_allowed" }).evaluate(req());
    assert.deepEqual(d.reasons, ["action_not_allowed"]);
  });

  it("policies are copied in and out (no aliasing)", async () => {
    const src = makePolicy();
    const p = new RestrictedWalletPolicy({ "agent-1": src }, { now: fixedNow });
    src.perTxLimitUsdc = "9999";
    const got = (await p.getPolicy("agent-1"))!;
    got.perTxLimitUsdc = "9999";
    assert.deepEqual((await p.evaluate(req({ amountUsdc: "6" }))).reasons, ["per_tx_limit_exceeded"]);
  });

  it("recordSpend rejects invalid amounts and timestamps", async () => {
    const p = mk();
    await assert.rejects(p.recordSpend("agent-1", "-1", "2026-12-10T12:00:00Z"), RangeError);
    await assert.rejects(p.recordSpend("agent-1", "1", "garbage"), RangeError);
  });
});
