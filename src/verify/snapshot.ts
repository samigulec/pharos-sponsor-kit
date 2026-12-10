import { formatEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PharosConfig } from "../config.js";
import type { PharosRpcClientLike } from "../rpc.js";
import { inspectSponsorPool, type SponsorPoolStatus } from "../monitor.js";
import { writeJsonArtifact } from "./helpers.js";

export interface AccountSnapshot {
  label: string;
  address: Address;
  balanceWei: bigint;
  balancePhrs: string;
  nonce: bigint;
  codeSizeBytes: number;
  quotas: Record<string, { method: string; value: bigint } | null>;
}

export interface FullSnapshot {
  capturedAt: string;
  label: string;
  chainId: bigint;
  blockNumber: bigint;
  baseFeePerGasWei: bigint;
  sponsors: SponsorPoolStatus[];
  accounts: AccountSnapshot[];
}

export async function captureSnapshot(
  rpc: PharosRpcClientLike,
  config: PharosConfig,
  label = "initial",
  save = true
): Promise<{ snapshot: FullSnapshot; filePath?: string }> {
  const [chainId, latestBlock] = await Promise.all([rpc.getChainId(), rpc.getBlock("latest")]);

  const sponsorTargets: Array<{ label: string; address: Address }> = [
    { label: "WarmupSponsor (FaucetSponsor)", address: config.warmupSponsorAddress },
    { label: "CoreSponsor (TargetedSponsor)", address: config.coreSponsorAddress },
  ];
  if (config.microPoolSponsorAddress) {
    sponsorTargets.push({ label: "MicroPoolSponsor", address: config.microPoolSponsorAddress });
  }

  const sponsors = await Promise.all(
    sponsorTargets.map((s) =>
      inspectSponsorPool(rpc, s.address, s.label, {
        registryAddress: config.sponsorRegistryAddress,
        blockMaxTxCount: config.guardBlockMaxTxCount,
        blockMaxGasLimit: config.guardBlockMaxGasLimit,
        warnHeadroomRatio: config.guardWaterLevelWarnRatio,
      })
    )
  );

  const accountKeys: Array<{ label: string; key?: `0x${string}` }> = [
    { label: "Account A", key: config.accountAPrivateKey },
    { label: "Account B", key: config.accountBPrivateKey },
    { label: "Account C", key: config.accountCPrivateKey },
  ];

  const accounts: AccountSnapshot[] = [];
  for (const item of accountKeys) {
    if (!item.key) continue;
    const address = privateKeyToAccount(item.key).address;
    const [balanceWei, nonce, code] = await Promise.all([
      rpc.getBalance(address, latestBlock.number),
      rpc.getTransactionCount(address, latestBlock.number),
      rpc.getCode(address, latestBlock.number),
    ]);

    const quotas: Record<string, { method: string; value: bigint } | null> = {};
    for (const s of sponsorTargets) {
      quotas[s.label] = await rpc.tryReadSponsorQuota(s.address, address, latestBlock.number);
    }

    accounts.push({
      label: item.label,
      address,
      balanceWei,
      balancePhrs: formatEther(balanceWei),
      nonce,
      codeSizeBytes: code === "0x" ? 0 : (code.length - 2) / 2,
      quotas,
    });
  }

  const snapshot: FullSnapshot = {
    capturedAt: new Date().toISOString(),
    label,
    chainId,
    blockNumber: latestBlock.number,
    baseFeePerGasWei: latestBlock.baseFeePerGas,
    sponsors,
    accounts,
  };

  let filePath: string | undefined;
  if (save) {
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_");
    filePath = writeJsonArtifact(`artifacts/snapshots/${safeLabel}.json`, snapshot);
  }

  return { snapshot, filePath };
}
