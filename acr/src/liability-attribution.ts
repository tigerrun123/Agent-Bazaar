/**
 * Ordered attribution rules for losses caused by an autonomous agent decision. Pure, zero I/O, no clock, no keys.
 * First matching rule wins. Facts are tri-state: true / false / undefined (= not established).
 * Default when evidence is insufficient: the deployer/operator is the primary party facing the counterparty, WITH recourse
 * rights against developer / model provider. This is a contractual default for design review, not a legal conclusion.
 */
import type { AttributionResult, LiabilityAttributionEvidence, ResponsibleParty, ResponsibilityReasonCode } from "../interfaces/responsibility.js";

function done(
  e: LiabilityAttributionEvidence,
  primary: ResponsibleParty,
  allocation: AttributionResult["allocation"],
  ruleId: string,
  reasons: ResponsibilityReasonCode[],
  defaultApplied = false,
): AttributionResult {
  return { jobId: e.jobId, primary, allocation, ruleId, reasons, defaultApplied };
}

export function attributeLiability(e: LiabilityAttributionEvidence): AttributionResult {
  const p = e.provenance;

  // R0: the buyer caused the loss.
  if (e.buyerCausedLoss === true) return done(e, "buyer", [{ party: "buyer", share: "1" }], "R0_buyer_caused", ["OK"]);

  // R1: provenance missing -> cannot attribute to a component; default to deployer with recourse.
  const provenanceMissing = p.agentVersionHash === undefined || p.deployerId === undefined || p.policyHash === undefined;
  if (provenanceMissing) {
    return done(
      e,
      "deployer",
      [{ party: "deployer", share: "1", hasRecourseAgainst: ["developer", "model_provider"] }],
      "R1_provenance_missing_default_deployer",
      ["ATTRIBUTION_EVIDENCE_INSUFFICIENT"],
      true,
    );
  }

  // R2: deployer went outside declared capability or violated the policy in force.
  if (e.deployerOutsideDeclaredCapability === true || e.deployerViolatedPolicy === true) {
    return done(e, "deployer", [{ party: "deployer", share: "1" }], "R2_deployer_out_of_scope", ["OK"]);
  }

  // R3: deployed code differs from the attested version. Who changed it is not established here.
  if (e.deployedCodeDiffersFromAttested === true) {
    return done(
      e,
      "deployer",
      [{ party: "deployer", share: "1", hasRecourseAgainst: ["developer"] }],
      "R3_code_differs_from_attested",
      ["OK"],
    );
  }

  // R4/R5: defects established against developer and/or model provider.
  const dev = e.developerDefectEstablished === true;
  const model = e.modelProviderBreachedTerms === true;
  if (dev && model) {
    return done(
      e,
      "deployer",
      [
        { party: "deployer", share: "1", hasRecourseAgainst: ["developer", "model_provider"] },
      ],
      "R4_both_developer_and_model_provider_established_default_deployer",
      ["ATTRIBUTION_CONFLICTING_EVIDENCE"],
      true,
    );
  }
  if (dev) return done(e, "developer", [{ party: "developer", share: "1" }], "R5_developer_defect", ["OK"]);
  if (model) return done(e, "model_provider", [{ party: "model_provider", share: "1" }], "R6_model_provider_breach", ["OK"]);

  // R7: nothing established -> default deployer with recourse.
  return done(
    e,
    "deployer",
    [{ party: "deployer", share: "1", hasRecourseAgainst: ["developer", "model_provider"] }],
    "R7_insufficient_evidence_default_deployer",
    ["ATTRIBUTION_EVIDENCE_INSUFFICIENT"],
    true,
  );
}
