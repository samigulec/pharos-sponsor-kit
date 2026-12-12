import { formatEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { explorerTxUrl, type PharosConfig } from "../config.js";
import type { PharosRpcClient } from "../rpc.js";
import { runPreflightGuard, type PreflightReport } from "../preflight.js";
import { auditTransactionFee, type TxFeeAttribution } from "../auditor.js";
import {
  buildAndSendSponsoredTx,
  encodeReferenceAppCall,
  getRecommendedFees,
  requireEnvKey,
  writeJsonArtifact,
} from "./helpers.js";
import type { SponsoredTxUnsigned } from "../tx0x53.js";

export interface WarmupResult {
  executedAt: string;
  account: Address;
  faucetSponsor: Address;
  initialNonce: bigint;
  initialBalanceWei: bigint;
  activationCheck: {
    hasSentTxBefore: boolean;
    allowance: bigint | null;
    note: string;
  };
  validTx: {
    preflight: PreflightReport;
    rpcAccepted: boolean;
    rpcError?: string;
    txHash: Hex;
    explorerUrl: string;
    audit?: TxFeeAttribution;
  };
  rejectedTx: {
    description: string;
    preflight: PreflightReport;
    rpcAccepted: boolean;
    rpcError?: string;
    txHash: Hex;
    audit?: TxFeeAttribution;
  };
  finalNonce: bigint;
  finalBalanceWei: bigint;
}

/**
 * Challenge Step 1 — Warmup Verification:
 * 1. Check activation status & FaucetSponsor allowance.
 * 2. Send one valid 0x53 sponsored tx through FaucetSponsor.
 * 3. Send one intentionally rejected request (oversized gas / invalid payerData or unpermitted call)
 *    and compare outcome, receipts, and sender balances.
 */
export async function runWarmupVerification(
  rpc: PharosRpcClient,
  config: PharosConfig
): Promise<{ result: WarmupResult; artifactPath: string }> {
  const key = requireEnvKey(config.warmupPrivateKey, "WARMUP_PRIVATE_KEY (or ACCOUNT_A_PRIVATE_KEY)");
  const sender = privateKeyToAccount(key).address;
  const sponsor = config.warmupSponsorAddress;

  const [initialNonce, initialBalanceWei, allowanceRes, fees] = await Promise.all([
    rpc.getTransactionCount(sender, "latest"),
    rpc.getBalance(sender, "latest"),
    rpc.tryReadSponsorQuota(sponsor, sender, "latest"),
    getRecommendedFees(rpc),
  ]);

  const target: Address = config.referenceAppAddress ?? sponsor;
  // Calling FaucetSponsor.currentPeriod() (0x06040618) is a proven, minimal warmup call on Atlantic Testnet
  const validData: Hex = config.referenceAppAddress
    ? encodeReferenceAppCall(config.referenceAppFunctionSig, 1n)
    : "0x06040618";

  // 1. Valid sponsored tx preflight + broadcast
  const validUnsigned: SponsoredTxUnsigned = {
    chainId: BigInt(config.chainId),
    nonce: initialNonce,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    maxFeePerGas: fees.maxFeePerGas,
    gasLimit: 150_000n,
    to: target,
    value: 0n,
    data: validData,
    accessList: [],
    payer: sponsor,
    payerData: "0x",
  };

  const validPreflight = await runPreflightGuard(rpc, validUnsigned, sender, {
    registryAddress: config.sponsorRegistryAddress,
    maxPolicyGasLimit: config.guardMaxGasLimit,
  });

  const validSent = await buildAndSendSponsoredTx(rpc, config, {
    senderPrivateKey: key,
    payer: sponsor,
    payerData: "0x",
    to: target,
    data: validData,
    gasLimit: 150_000n,
    nonce: initialNonce,
  });

  let validAudit: TxFeeAttribution | undefined;
  if (validSent.rpcAccepted) {
    await rpc.waitForReceipt(validSent.txHash);
    validAudit = await auditTransactionFee(rpc, validSent.txHash, {
      registryAddress: config.sponsorRegistryAddress,
      knownPayer: sponsor,
    });
  }

  // 2. Intentionally rejected request: oversized gas (15M < 20M protocol cap so it reaches FaucetSponsor.willPay) & nonzero value
  const nextNonce = await rpc.getTransactionCount(sender, "pending");
  const rejectedUnsigned: SponsoredTxUnsigned = {
    chainId: BigInt(config.chainId),
    nonce: nextNonce,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    maxFeePerGas: fees.maxFeePerGas,
    gasLimit: 15_000_000n,
    to: "0x000000000000000000000000000000000000dEaD",
    value: 1n,
    data: "0xdeadbeef",
    accessList: [],
    payer: sponsor,
    payerData: "0xdeadbeef",
  };

  const rejectedPreflight = await runPreflightGuard(rpc, rejectedUnsigned, sender, {
    registryAddress: config.sponsorRegistryAddress,
    maxPolicyGasLimit: config.guardMaxGasLimit,
  });

  const rejectedSent = await buildAndSendSponsoredTx(rpc, config, {
    senderPrivateKey: key,
    payer: sponsor,
    payerData: "0xdeadbeef",
    to: "0x000000000000000000000000000000000000dEaD",
    value: 1n,
    data: "0xdeadbeef",
    gasLimit: 15_000_000n,
    nonce: nextNonce,
  });

  let rejectedAudit: TxFeeAttribution | undefined;
  if (rejectedSent.rpcAccepted) {
    try {
      await rpc.waitForReceipt(rejectedSent.txHash, 15_000);
      rejectedAudit = await auditTransactionFee(rpc, rejectedSent.txHash, {
        registryAddress: config.sponsorRegistryAddress,
        knownPayer: sponsor,
      });
    } catch {
      // Dropped from mempool after admission rejection
    }
  }

  const [finalNonce, finalBalanceWei] = await Promise.all([
    rpc.getTransactionCount(sender, "latest"),
    rpc.getBalance(sender, "latest"),
  ]);

  const result: WarmupResult = {
    executedAt: new Date().toISOString(),
    account: sender,
    faucetSponsor: sponsor,
    initialNonce,
    initialBalanceWei,
    activationCheck: {
      hasSentTxBefore: initialNonce > 0n || initialBalanceWei > 0n,
      allowance: allowanceRes?.value ?? null,
      note:
        initialNonce > 0n || initialBalanceWei > 0n
          ? `Address is activated on-chain (nonce=${initialNonce}, balance=${formatEther(initialBalanceWei)} PHRS).`
          : `Address has nonce=0 and balance=0; complete one-time on-chain activation (receive small PHRS or send 1 tx) before sending 0x53 txs.`,
    },
    validTx: {
      preflight: validPreflight,
      rpcAccepted: validSent.rpcAccepted,
      rpcError: validSent.rpcError,
      txHash: validSent.txHash,
      explorerUrl: explorerTxUrl(config, validSent.txHash),
      audit: validAudit,
    },
    rejectedTx: {
      description:
        "Intentionally unauthorized 0x53 request (nonzero value, unapproved target/selector, oversized gasLimit=25M).",
      preflight: rejectedPreflight,
      rpcAccepted: rejectedSent.rpcAccepted,
      rpcError: rejectedSent.rpcError,
      txHash: rejectedSent.txHash,
      audit: rejectedAudit,
    },
    finalNonce,
    finalBalanceWei,
  };

  const artifactPath = writeJsonArtifact("artifacts/warmup.json", result);
  return { result, artifactPath };
}
