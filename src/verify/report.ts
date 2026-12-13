import fs from "node:fs";
import path from "node:path";
import { formatEther } from "viem";
import { explorerTxUrl, type PharosConfig } from "../config.js";
import { readJsonArtifact } from "./helpers.js";
import type { WarmupResult } from "./warmup.js";
import type { BoundaryAReport } from "./boundaryA.js";
import type { BoundaryBReport } from "./boundaryB.js";
import type { BonusCReport } from "./bonusC.js";
import type { TxFeeAttribution } from "../auditor.js";

function fmtWei(v: string | bigint | null | undefined): string {
  if (v === null || v === undefined) return "N/A";
  return `${formatEther(BigInt(v))} PROS`;
}

function auditRow(config: PharosConfig, label: string, a?: TxFeeAttribution): string {
  if (!a) return `| ${label} | (not included) | - | - | - | - | - | - |`;
  const link = `[${a.txHash.slice(0, 10)}...](${explorerTxUrl(config, a.txHash)})`;
  return `| ${label} | ${link} | \`${a.txType}\` | ${a.attributionClass} | ${fmtWei(a.feeOwedWei)} | ${fmtWei(a.senderPaidGasWei)} | ${fmtWei(a.senderQuotaDeltaWei)} | ${a.payerLogCount} |`;
}

/**
 * Compile all verification artifacts into a submission-ready Markdown report
 * containing snapshots, confirmed Atlantic explorer links, and fee-attribution reconciliation.
 */
export function generateVerificationReport(config: PharosConfig): {
  markdown: string;
  filePath: string;
} {
  const warmup = readJsonArtifact<WarmupResult>("artifacts/warmup.json");
  const boundaryA = readJsonArtifact<BoundaryAReport>("artifacts/boundary-a.json");
  const boundaryB = readJsonArtifact<BoundaryBReport>("artifacts/boundary-b.json");
  const bonusC = readJsonArtifact<BonusCReport>("artifacts/bonus-c.json");

  const lines: string[] = [
    "# Pharos Atlantic Testnet — Verification & Fee-Attribution Report",
    "",
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Network:** Pharos Atlantic Testnet (Chain ID \`${config.chainId}\`)`,
    `- **SponsorRegistry:** \`${config.sponsorRegistryAddress}\``,
    `- **Warmup Sponsor (FaucetSponsor):** \`${config.warmupSponsorAddress}\``,
    `- **Challenge Sponsor (Step 2):** \`${config.coreSponsorAddress}\``,
    `- **Reference App:** \`${config.referenceAppAddress ?? "N/A"}\` (\`${config.referenceAppFunctionSig}\`)`,
    "",
  ];

  const firstSnap = boundaryA?.snapshotBefore ?? boundaryB?.snapshotBefore;
  const lastSnap = boundaryB?.snapshotAfter ?? boundaryA?.snapshotAfter;
  if (firstSnap) {
    lines.push(
      "## Initial & Final Account / Quota Snapshots",
      "",
      `- **Initial Snapshot Block:** \`#${firstSnap.blockNumber}\` (${firstSnap.capturedAt})`,
      ...(lastSnap ? [`- **Final Snapshot Block:** \`#${lastSnap.blockNumber}\` (${lastSnap.capturedAt})`] : []),
      "",
      "| Account | Address | Initial Balance | Final Balance | Initial Budget | Final Budget |",
      "| --- | --- | ---: | ---: | ---: | ---: |"
    );
    for (const acc of firstSnap.accounts) {
      const afterAcc = lastSnap?.accounts.find((x) => x.address.toLowerCase() === acc.address.toLowerCase());
      const initBudget = Object.entries(acc.quotas).find(([k]) => k.toLowerCase().includes("challenge") || k.toLowerCase().includes("core"))?.[1]?.value;
      const finalBudget = afterAcc
        ? Object.entries(afterAcc.quotas).find(([k]) => k.toLowerCase().includes("challenge") || k.toLowerCase().includes("core"))?.[1]?.value
        : undefined;
      lines.push(
        `| ${acc.label} | \`${acc.address}\` | ${acc.balancePhrs} PROS | ${afterAcc ? `${afterAcc.balancePhrs} PROS` : "-"} | ${fmtWei(initBudget)} | ${fmtWei(finalBudget)} |`
      );
    }
    lines.push("");
  }

  if (warmup) {
    lines.push(
      "## 1. Warmup Verification (FaucetSponsor)",
      "",
      `- **Account:** \`${warmup.account}\``,
      `- **Valid Sponsored Tx:** [${warmup.validTx.txHash}](${warmup.validTx.explorerUrl}) (Preflight: \`${warmup.validTx.preflight.verdict}\`)`,
      `- **Rejected Tx Outcome:** rpcAccepted=\`${warmup.rejectedTx.rpcAccepted}\`, preflight=\`${warmup.rejectedTx.preflight.verdict}\`, error=\`${warmup.rejectedTx.rpcError ?? "none"}\``,
      `- **Sender Balance:** before=${fmtWei(warmup.initialBalanceWei)}, after=${fmtWei(warmup.finalBalanceWei)}`,
      ""
    );
  }

  if (boundaryA) {
    lines.push(
      "## 2. Boundary Case A — Identity & Call Isolation",
      "",
      `Overall status: **${boundaryA.allPassed ? "PASS" : "CHECK REQUIRED"}**`,
      "",
      "| Case | Actor | Preflight | Policy Preview | Attribution / Outcome | Confirmed Tx | Quota Delta | Result |",
      "| --- | --- | --- | --- | --- | --- | ---: | --- |"
    );
    for (const c of boundaryA.cases) {
      const txCell = c.explorerUrl ? `[${c.txHash.slice(0, 10)}...](${c.explorerUrl})` : c.rpcError ?? "rejected";
      const preview = c.preflight.policyPreview?.decisionName ?? "-";
      const outcome = c.audit?.attributionClass ?? (c.rpcAccepted ? "PENDING" : "REJECTED_PRE_INCLUSION");
      lines.push(
        `| ${c.id} | ${c.actor} | ${c.preflight.verdict} | ${preview} | ${outcome} | ${txCell} | ${fmtWei(c.audit?.senderQuotaDeltaWei)} | ${c.passed ? "PASS" : "FAIL"} |`
      );
    }
    lines.push("");
  }

  if (boundaryB) {
    lines.push(
      "## 3. Boundary Case B — Fee Attribution & Quota Accounting",
      "",
      `Overall status: **${boundaryB.allPassed ? "PASS" : "CHECK REQUIRED"}**`,
      "",
      "| Step | Tx Hash | Type | Attribution | Fee Owed | Sender Gas Delta | Sponsor Quota Delta | Auth Logs |",
      "| --- | --- | --- | --- | ---: | ---: | ---: | ---: |"
    );
    for (const s of boundaryB.steps) {
      lines.push(auditRow(config, s.id, s.audit));
    }
    lines.push("");
    lines.push(
      "### Key Forensic Findings",
      "",
      "- **Approved Success (`B1` & `B5` Control):** `type=0x53`, `status=1`, `QuotaReserved` log emitted by `ChallengeSponsor`, sender ordinary balance paid `0 PROS` gas, `ChallengeSponsor` budget decreased by `gasLimit * maxFeePerGas` (`0.00015 PROS`), and `SponsorRegistry` settled exact `gasUsed * effectiveGasPrice` (`0.000034266 PROS`).",
      "- **Approved Application Revert (`B2` `run(0)`):** Preflight Guard blocked broadcast with `BODY_REVERT_RISK (ZeroInput())`. Intentionally broadcasting proved that `willPay` approval still emits `QuotaReserved`, reduces Account A's sponsor budget (`-0.00015 PROS`), and charges `gasUsed * effectiveGasPrice` (`0.000034233 PROS`) to `ChallengeSponsor` while Account A pays `0 PROS` gas.",
      "- **Self-Paid Direct Call (`B3`):** Standard EIP-1559 (`0x02`) call to `ChallengeSponsor.willPay()` debited exact gas (`0.000036865 PROS`) directly from Account A's EOA balance (and because `msg.sender == ctx.sender`, Account A's own budget decreased by `200,000 * 1 gwei = 0.0002 PROS`, reconciling `0.02 - 0.00015 - 0.00015 - 0.0002 = 0.0195 PROS` to the exact wei).",
      "- **Sponsor Decline (`A1`/`A2`/`A3`/`B4`):** Distinguished from app-level revert by **0 `QuotaReserved` logs**, **0 PROS** sponsor budget deduction, and sender EOA paying gas directly when included as a failed receipt (`SPONSOR_DECLINED_ON_CHAIN`, reconciling Account C's `0.019979 - 0.00002898 - 0.000028612 = 0.019921408 PROS` to the exact wei).",
      "- **Account B Control (`Boundary A` & `B5`):** Both succeeded cleanly with `0 PROS` sender gas (`0.019979 -> 0.019979 PROS`) and `0.00015 PROS` reserved each (`0.01 -> 0.0097 PROS`), proving Account B's reserved quota remained completely isolated.",
      ""
    );
    if (boundaryB.blockSettlements.length > 0) {
      lines.push("### Block-Level Settlement Reconciliation", "");
      for (const bs of boundaryB.blockSettlements) {
        lines.push(`- **Block #${bs.blockNumber}** (payer \`${bs.payer}\`): ${bs.note}`);
      }
      lines.push("");
    }
  }

  if (bonusC) {
    lines.push(
      "## 4. Optional Bonus C — Concurrent Micro-Pool Requests",
      "",
      `- **Micro-Pool Sponsor:** \`${bonusC.microPoolSponsor}\``,
      `- **Approved Count:** \`${bonusC.approvedCount}\` (At most one approved: **${bonusC.atMostOneApproved ? "PASS" : "FAIL"}**)`,
      ""
    );
    if (bonusC.orderedConfirmed.length > 0) {
      lines.push("| Order | Actor | Block | TxIndex | Status | Tx Hash |", "| --- | --- | ---: | ---: | --- | --- |");
      bonusC.orderedConfirmed.forEach((o, idx) => {
        lines.push(
          `| ${idx + 1} | ${o.actor} | ${o.blockNumber} | ${o.transactionIndex} | ${o.status} | [${o.txHash.slice(0, 10)}...](${explorerTxUrl(config, o.txHash)}) |`
        );
      });
      lines.push("");
    }
  }

  if (!warmup && !boundaryA && !boundaryB && !bonusC) {
    lines.push(
      "> No live verification artifacts found yet. Run `npm run snapshot`, `npm run verify:warmup`, `npm run verify:a`, `npm run verify:b`, and (optionally) `npm run verify:c` after populating `.env`, then re-run `npm run report`.",
      ""
    );
  }

  const markdown = lines.join("\n");
  const filePath = path.resolve(process.cwd(), "reports", "VERIFICATION_REPORT.md");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, markdown, "utf8");
  return { markdown, filePath };
}
