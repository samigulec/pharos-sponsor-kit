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
  return `${formatEther(BigInt(v))} PHRS`;
}

function auditRow(config: PharosConfig, label: string, a?: TxFeeAttribution): string {
  if (!a) return `| ${label} | (not included) | - | - | - | - | - |`;
  const link = `[${a.txHash.slice(0, 10)}...](${explorerTxUrl(config, a.txHash)})`;
  return `| ${label} | ${link} | \`${a.txType}\` | ${a.attributionClass} | ${fmtWei(a.feeOwedWei)} | ${fmtWei(a.senderPaidGasWei)} | ${fmtWei(a.vaultBlockDebitWei)} |`;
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
    `- **Core Sponsor (TargetedSponsor):** \`${config.coreSponsorAddress}\``,
    "",
  ];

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
      "| Case | Actor | Preflight | RPC Accepted | Confirmed Tx | Result |",
      "| --- | --- | --- | --- | --- | --- |"
    );
    for (const c of boundaryA.cases) {
      const txCell = c.explorerUrl ? `[${c.txHash.slice(0, 10)}...](${c.explorerUrl})` : c.rpcError ?? "rejected";
      lines.push(
        `| ${c.id} | ${c.actor} | ${c.preflight.verdict} | ${c.rpcAccepted} | ${txCell} | ${c.passed ? "PASS" : "FAIL"} |`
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
      "| Step | Tx Hash | Type | Attribution | Fee Owed | Sender Gas Delta | Vault Block Debit |",
      "| --- | --- | --- | --- | ---: | ---: | ---: |"
    );
    for (const s of boundaryB.steps) {
      lines.push(auditRow(config, s.id, s.audit));
    }
    lines.push("");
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
