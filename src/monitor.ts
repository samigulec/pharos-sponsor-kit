import { formatEther, type Address } from "viem";
import type { Erc165ProbeResult, PharosRpcClientLike, VaultState } from "./rpc.js";
import { computeWaterLevel } from "./preflight.js";

export type PoolHealthStatus =
  | "HEALTHY"
  | "LOW_HEADROOM"
  | "WITHDRAW_PENDING"
  | "BELOW_WATER_LEVEL"
  | "EMPTY"
  | "REGISTRY_PAUSED";

export interface SponsorPoolStatus {
  label: string;
  sponsor: Address;
  kind: "EOA" | "CONTRACT";
  vault: VaultState;
  erc165: Erc165ProbeResult;
  waterLevelWei?: bigint;
  headroomRatio?: number;
  status: PoolHealthStatus;
  alerts: string[];
}

export interface MonitorOptions {
  registryAddress: Address;
  payerMaxGasPrice?: bigint;
  blockMaxTxCount?: bigint;
  blockMaxGasLimit?: bigint;
  warnHeadroomRatio?: number;
  lowBalanceWarnWei?: bigint;
}

export function classifyPoolHealth(
  vault: VaultState,
  waterLevelWei?: bigint,
  warnHeadroomRatio = 1.25,
  lowBalanceWarnWei = 10_000_000_000_000_000_000n // 10 PHRS default soft threshold
): { status: PoolHealthStatus; headroomRatio?: number; alerts: string[] } {
  const alerts: string[] = [];

  if (vault.registryPaused) {
    alerts.push("SponsorRegistry is paused — all sponsorship halted.");
    return { status: "REGISTRY_PAUSED", alerts };
  }
  if (vault.withdrawPendingAmount > 0n) {
    alerts.push(
      `Pending withdrawal of ${formatEther(vault.withdrawPendingAmount)} PHRS disqualifies sponsorship until claimed.`
    );
    return { status: "WITHDRAW_PENDING", alerts };
  }
  if (vault.lockedBalance === 0n) {
    alerts.push("Locked vault balance is 0 PHRS.");
    return { status: "EMPTY", alerts };
  }

  if (waterLevelWei !== undefined && waterLevelWei > 0n) {
    const headroomRatio = Number(vault.lockedBalance) / Number(waterLevelWei);
    if (vault.lockedBalance < waterLevelWei) {
      alerts.push(
        `Locked balance (${formatEther(vault.lockedBalance)} PHRS) < water level (${formatEther(waterLevelWei)} PHRS).`
      );
      return { status: "BELOW_WATER_LEVEL", headroomRatio, alerts };
    }
    if (headroomRatio < warnHeadroomRatio) {
      alerts.push(
        `Low headroom: ${headroomRatio.toFixed(2)}x water level (warn threshold ${warnHeadroomRatio}x).`
      );
      return { status: "LOW_HEADROOM", headroomRatio, alerts };
    }
    return { status: "HEALTHY", headroomRatio, alerts };
  }

  if (vault.lockedBalance < lowBalanceWarnWei) {
    alerts.push(
      `Locked balance (${formatEther(vault.lockedBalance)} PHRS) is below low-balance threshold (${formatEther(lowBalanceWarnWei)} PHRS).`
    );
    return { status: "LOW_HEADROOM", alerts };
  }

  return { status: "HEALTHY", alerts };
}

export async function inspectSponsorPool(
  rpc: PharosRpcClientLike,
  sponsor: Address,
  label: string,
  options: MonitorOptions
): Promise<SponsorPoolStatus> {
  const [vault, erc165] = await Promise.all([
    rpc.getVaultState(options.registryAddress, sponsor, "latest"),
    rpc.probeErc165Sponsor(sponsor, "latest"),
  ]);

  const waterLevelWei =
    options.payerMaxGasPrice !== undefined
      ? computeWaterLevel(
          options.blockMaxTxCount ?? 1_000n,
          options.blockMaxGasLimit ?? 30_000_000n,
          options.payerMaxGasPrice
        )
      : undefined;

  const { status, headroomRatio, alerts } = classifyPoolHealth(
    vault,
    waterLevelWei,
    options.warnHeadroomRatio ?? 1.25,
    options.lowBalanceWarnWei
  );

  if (erc165.hasCode && !erc165.compliant) {
    alerts.push(
      "Contract sponsor does not pass all 3 SponsorRegistry ERC-165 probes (new top-ups require ERC-165 compliance under the Pharos 0x53 EIP)."
    );
  }

  return {
    label,
    sponsor,
    kind: erc165.hasCode ? "CONTRACT" : "EOA",
    vault,
    erc165,
    waterLevelWei,
    headroomRatio,
    status,
    alerts,
  };
}

export function formatPoolMonitorMarkdown(results: SponsorPoolStatus[], blockNumber: bigint): string {
  const lines: string[] = [
    `### SponsorRegistry Pool Monitor (Block #${blockNumber.toString()})`,
    "",
    "| Label | Sponsor | Kind | Locked (PHRS) | Pending Withdraw | ERC-165 | Status |",
    "| --- | --- | --- | ---: | ---: | --- | --- |",
  ];

  for (const r of results) {
    lines.push(
      `| ${r.label} | \`${r.sponsor}\` | ${r.kind} | ${formatEther(r.vault.lockedBalance)} | ${formatEther(r.vault.withdrawPendingAmount)} | ${r.erc165.compliant ? "PASS" : "LEGACY/WARN"} | **${r.status}** |`
    );
  }

  const allAlerts = results.flatMap((r) => r.alerts.map((a) => `- **${r.label}** (\`${r.sponsor}\`): ${a}`));
  if (allAlerts.length > 0) {
    lines.push("", "#### Alerts", ...allAlerts);
  }

  return lines.join("\n");
}
