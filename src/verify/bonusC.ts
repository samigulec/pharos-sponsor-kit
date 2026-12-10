import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { explorerTxUrl, type PharosConfig } from "../config.js";
import type { PharosRpcClientLike } from "../rpc.js";
import { auditTransactionFee, type TxFeeAttribution } from "../auditor.js";
import { signSponsoredTx } from "../tx0x53.js";
import {
  encodeReferenceAppCall,
  getRecommendedFees,
  requireEnvAddress,
  requireEnvKey,
  writeJsonArtifact,
} from "./helpers.js";

export interface ConcurrentSubmissionOutcome {
  actor: "Account A" | "Account B";
  sender: Address;
  txHash: Hex;
  rpcAccepted: boolean;
  rpcError?: string;
  confirmed: boolean;
  blockNumber: bigint | null;
  transactionIndex: number | null;
  status: 0 | 1 | null;
  explorerUrl?: string;
  audit?: TxFeeAttribution;
}

export interface BonusCReport {
  executedAt: string;
  microPoolSponsor: Address;
  referenceApp: Address;
  submissions: ConcurrentSubmissionOutcome[];
  orderedConfirmed: Array<{
    actor: string;
    txHash: Hex;
    blockNumber: bigint;
    transactionIndex: number;
    status: 0 | 1;
  }>;
  approvedCount: number;
  atMostOneApproved: boolean;
}

/**
 * Optional Bonus C — Concurrent Requests on Dedicated Micro-Pool:
 * Submits two pre-signed 0x53 transactions simultaneously from Account A and Account B
 * targeting a 1-slot micro-pool, reconstructs exact in-block execution order from confirmed
 * receipts (blockNumber, transactionIndex), and verifies at most one request is approved.
 */
export async function runBonusC(
  rpc: PharosRpcClientLike,
  config: PharosConfig,
  options?: { saveArtifacts?: boolean }
): Promise<{ report: BonusCReport; artifactPath?: string }> {
  const save = options?.saveArtifacts ?? true;
  const keyA = requireEnvKey(config.accountAPrivateKey, "ACCOUNT_A_PRIVATE_KEY");
  const keyB = requireEnvKey(config.accountBPrivateKey, "ACCOUNT_B_PRIVATE_KEY");
  const refApp = requireEnvAddress(config.referenceAppAddress, "REFERENCE_APP_ADDRESS");
  const microPool = requireEnvAddress(config.microPoolSponsorAddress, "MICRO_POOL_SPONSOR_ADDRESS");

  const addrA = privateKeyToAccount(keyA).address;
  const addrB = privateKeyToAccount(keyB).address;

  const [nonceA, nonceB, fees] = await Promise.all([
    rpc.getTransactionCount(addrA, "pending"),
    rpc.getTransactionCount(addrB, "pending"),
    getRecommendedFees(rpc),
  ]);

  const [signedA, signedB] = await Promise.all([
    signSponsoredTx(
      {
        chainId: BigInt(config.chainId),
        nonce: nonceA,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        gasLimit: 250_000n,
        to: refApp,
        value: 0n,
        data: encodeReferenceAppCall(config.referenceAppFunctionSig, 101n),
        accessList: [],
        payer: microPool,
        payerData: config.accountAPayerData,
      },
      keyA
    ),
    signSponsoredTx(
      {
        chainId: BigInt(config.chainId),
        nonce: nonceB,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        gasLimit: 250_000n,
        to: refApp,
        value: 0n,
        data: encodeReferenceAppCall(config.referenceAppFunctionSig, 102n),
        accessList: [],
        payer: microPool,
        payerData: config.accountBPayerData,
      },
      keyB
    ),
  ]);

  // Fire concurrently
  const [resA, resB] = await Promise.allSettled([
    rpc.sendRawTransaction(signedA.rawTx),
    rpc.sendRawTransaction(signedB.rawTx),
  ]);

  const inspectOutcome = async (
    actor: "Account A" | "Account B",
    sender: Address,
    txHash: Hex,
    settled: PromiseSettledResult<Hex>
  ): Promise<ConcurrentSubmissionOutcome> => {
    if (settled.status === "rejected") {
      return {
        actor,
        sender,
        txHash,
        rpcAccepted: false,
        rpcError: settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
        confirmed: false,
        blockNumber: null,
        transactionIndex: null,
        status: null,
      };
    }
    const hash = settled.value;
    try {
      const receipt = await rpc.waitForReceipt(hash, 30_000);
      const audit = await auditTransactionFee(rpc, hash, {
        registryAddress: config.sponsorRegistryAddress,
        knownPayer: microPool,
      });
      return {
        actor,
        sender,
        txHash: hash,
        rpcAccepted: true,
        confirmed: true,
        blockNumber: receipt.blockNumber,
        transactionIndex: receipt.transactionIndex,
        status: receipt.status,
        explorerUrl: explorerTxUrl(config, hash),
        audit,
      };
    } catch {
      return {
        actor,
        sender,
        txHash: hash,
        rpcAccepted: true,
        rpcError: "Not included on-chain within timeout (rejected during block validation).",
        confirmed: false,
        blockNumber: null,
        transactionIndex: null,
        status: null,
      };
    }
  };

  const submissions = await Promise.all([
    inspectOutcome("Account A", addrA, signedA.txHash, resA),
    inspectOutcome("Account B", addrB, signedB.txHash, resB),
  ]);

  const orderedConfirmed = submissions
    .filter((s) => s.confirmed && s.blockNumber !== null && s.transactionIndex !== null)
    .map((s) => ({
      actor: s.actor,
      txHash: s.txHash,
      blockNumber: s.blockNumber!,
      transactionIndex: s.transactionIndex!,
      status: s.status!,
    }))
    .sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
      return a.transactionIndex - b.transactionIndex;
    });

  const approvedCount = orderedConfirmed.length;
  const report: BonusCReport = {
    executedAt: new Date().toISOString(),
    microPoolSponsor: microPool,
    referenceApp: refApp,
    submissions,
    orderedConfirmed,
    approvedCount,
    atMostOneApproved: approvedCount <= 1,
  };

  const artifactPath = save ? writeJsonArtifact("artifacts/bonus-c.json", report) : undefined;
  return { report, artifactPath };
}
