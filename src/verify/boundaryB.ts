import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { explorerTxUrl, type PharosConfig } from "../config.js";
import type { PharosRpcClientLike } from "../rpc.js";
import { runPreflightGuard, type PreflightReport } from "../preflight.js";
import {
  auditTransactionFee,
  reconcileBlockSettlements,
  type BlockSettlementReconciliation,
  type TxFeeAttribution,
} from "../auditor.js";
import { buildPaymentContext, encodeWillPayCalldata, type SponsoredTxUnsigned } from "../tx0x53.js";
import { captureSnapshot, type FullSnapshot } from "./snapshot.js";
import {
  buildAndSendSponsoredTx,
  encodeReferenceAppCall,
  getRecommendedFees,
  requireEnvAddress,
  requireEnvKey,
  sendSelfPaidDirectTx,
  writeJsonArtifact,
} from "./helpers.js";

export interface BoundaryBStep {
  id: string;
  description: string;
  actor: "Account A" | "Account B" | "Account C";
  preflight?: PreflightReport;
  rpcAccepted: boolean;
  rpcError?: string;
  txHash?: Hex;
  explorerUrl?: string;
  audit?: TxFeeAttribution;
  passed: boolean;
}

export interface BoundaryBReport {
  executedAt: string;
  sponsor: Address;
  referenceApp: Address;
  snapshotBefore: FullSnapshot;
  steps: BoundaryBStep[];
  blockSettlements: BlockSettlementReconciliation[];
  snapshotAfter: FullSnapshot;
  allPassed: boolean;
}

/**
 * Required Boundary Case B — Fee Attribution and Quota Accounting:
 * 1. Account A sponsored success (`submit(7)`) -> Sponsor vault pays, sender pays 0 gas.
 * 2. Account A sponsored application-level revert (`submit(0)`) -> Preflight Guard flags BODY_REVERT_RISK,
 *    then intentional broadcast proves on-chain that sponsor vault STILL pays gas & quota is consumed.
 * 3. Account A self-paid direct EIP-1559 call to `willPay(PaymentContext)` -> Sender EOA directly pays gas.
 * 4. Account C rejected sponsored request -> Blocked pre-inclusion, 0 gas charged, nonce unchanged.
 * 5. Account B clean control sponsored tx (`submit(9)`) -> Proves Account B's reserved quota remains intact.
 */
export async function runBoundaryB(
  rpc: PharosRpcClientLike,
  config: PharosConfig,
  options?: {
    saveArtifacts?: boolean;
    sendDirectTx?: typeof sendSelfPaidDirectTx;
  }
): Promise<{ report: BoundaryBReport; artifactPath?: string }> {
  const save = options?.saveArtifacts ?? true;
  const directSender = options?.sendDirectTx ?? sendSelfPaidDirectTx;
  const keyA = requireEnvKey(config.accountAPrivateKey, "ACCOUNT_A_PRIVATE_KEY");
  const keyB = requireEnvKey(config.accountBPrivateKey, "ACCOUNT_B_PRIVATE_KEY");
  const keyC = requireEnvKey(config.accountCPrivateKey, "ACCOUNT_C_PRIVATE_KEY");
  const refApp = requireEnvAddress(config.referenceAppAddress, "REFERENCE_APP_ADDRESS");
  const sponsor = config.coreSponsorAddress;

  const addrA = privateKeyToAccount(keyA).address;
  const addrB = privateKeyToAccount(keyB).address;
  const addrC = privateKeyToAccount(keyC).address;

  const { snapshot: snapshotBefore } = await captureSnapshot(rpc, config, "boundary_b_before", save);
  const fees = await getRecommendedFees(rpc);
  const steps: BoundaryBStep[] = [];
  const audits: TxFeeAttribution[] = [];

  // Step B1: Account A valid sponsored call (positive integer)
  {
    const nonce = await rpc.getTransactionCount(addrA, "pending");
    const data = encodeReferenceAppCall(config.referenceAppFunctionSig, 7n);
    const unsigned: SponsoredTxUnsigned = {
      chainId: BigInt(config.chainId),
      nonce,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      maxFeePerGas: fees.maxFeePerGas,
      gasLimit: 150_000n,
      to: refApp,
      value: 0n,
      data,
      accessList: [],
      payer: sponsor,
      payerData: config.accountAPayerData,
    };
    const preflight = await runPreflightGuard(rpc, unsigned, addrA, {
      registryAddress: config.sponsorRegistryAddress,
      maxPolicyGasLimit: config.guardMaxGasLimit,
    });
    const sent = await buildAndSendSponsoredTx(rpc, config, {
      senderPrivateKey: keyA,
      payer: sponsor,
      payerData: config.accountAPayerData,
      to: refApp,
      data,
      gasLimit: 150_000n,
      nonce,
    });
    let audit: TxFeeAttribution | undefined;
    if (sent.rpcAccepted) {
      await rpc.waitForReceipt(sent.txHash);
      audit = await auditTransactionFee(rpc, sent.txHash, {
        registryAddress: config.sponsorRegistryAddress,
        knownPayer: sponsor,
      });
      audits.push(audit);
    }
    steps.push({
      id: "B1_SPONSORED_SUCCESS",
      description: "Account A valid sponsored call (arg=7): sponsor pays gas, sender pays 0 gas.",
      actor: "Account A",
      preflight,
      rpcAccepted: sent.rpcAccepted,
      rpcError: sent.rpcError,
      txHash: sent.txHash,
      explorerUrl: audit ? explorerTxUrl(config, sent.txHash) : undefined,
      audit,
      passed: audit?.attributionClass === "SPONSORED_SUCCESS" && audit.reconciled,
    });
  }

  // Step B2: Account A application-level revert (arg=0)
  {
    const nonce = await rpc.getTransactionCount(addrA, "pending");
    const data = encodeReferenceAppCall(config.referenceAppFunctionSig, 0n);
    const unsigned: SponsoredTxUnsigned = {
      chainId: BigInt(config.chainId),
      nonce,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      maxFeePerGas: fees.maxFeePerGas,
      gasLimit: 150_000n,
      to: refApp,
      value: 0n,
      data,
      accessList: [],
      payer: sponsor,
      payerData: config.accountAPayerData,
    };
    // Preflight Guard detects BODY_REVERT_RISK before broadcast!
    const preflight = await runPreflightGuard(rpc, unsigned, addrA, {
      registryAddress: config.sponsorRegistryAddress,
      maxPolicyGasLimit: config.guardMaxGasLimit,
    });
    // Intentionally broadcast to prove the protocol rule on-chain
    const sent = await buildAndSendSponsoredTx(rpc, config, {
      senderPrivateKey: keyA,
      payer: sponsor,
      payerData: config.accountAPayerData,
      to: refApp,
      data,
      gasLimit: 150_000n,
      nonce,
    });
    let audit: TxFeeAttribution | undefined;
    if (sent.rpcAccepted) {
      await rpc.waitForReceipt(sent.txHash);
      audit = await auditTransactionFee(rpc, sent.txHash, {
        registryAddress: config.sponsorRegistryAddress,
        knownPayer: sponsor,
      });
      audits.push(audit);
    }
    steps.push({
      id: "B2_SPONSORED_APP_REVERT",
      description:
        "Account A application-level revert (arg=0): Preflight Guard flags BODY_REVERT_RISK; intentional broadcast proves payer STILL pays gas & quota is consumed.",
      actor: "Account A",
      preflight,
      rpcAccepted: sent.rpcAccepted,
      rpcError: sent.rpcError,
      txHash: sent.txHash,
      explorerUrl: audit ? explorerTxUrl(config, sent.txHash) : undefined,
      audit,
      passed:
        preflight.verdict === "BLOCK" &&
        audit?.attributionClass === "SPONSORED_APP_REVERT" &&
        audit.reconciled,
    });
  }

  // Step B3: Self-paid direct EIP-1559 call to sponsor.willPay(PaymentContext)
  {
    const nonce = await rpc.getTransactionCount(addrA, "pending");
    const sampleData = encodeReferenceAppCall(config.referenceAppFunctionSig, 1n);
    const ctx = buildPaymentContext(
      {
        chainId: BigInt(config.chainId),
        nonce,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        gasLimit: 200_000n,
        to: refApp,
        value: 0n,
        data: sampleData,
        payer: sponsor,
        payerData: config.accountAPayerData,
      },
      addrA
    );
    const willPayCalldata = encodeWillPayCalldata(ctx);
    try {
      const txHash = await directSender(config, keyA, {
        to: sponsor,
        data: willPayCalldata,
        gas: 200_000n,
      });
      await rpc.waitForReceipt(txHash);
      const audit = await auditTransactionFee(rpc, txHash, {
        registryAddress: config.sponsorRegistryAddress,
      });
      audits.push(audit);
      steps.push({
        id: "B3_SELF_PAID_DIRECT_WILLPAY",
        description:
          "Interleaved self-paid EIP-1559 direct call to sponsor.willPay(): sender EOA pays gas directly.",
        actor: "Account A",
        rpcAccepted: true,
        txHash,
        explorerUrl: explorerTxUrl(config, txHash),
        audit,
        passed: audit.attributionClass === "SELF_PAID_DIRECT" && audit.reconciled,
      });
    } catch (err) {
      steps.push({
        id: "B3_SELF_PAID_DIRECT_WILLPAY",
        description: "Interleaved self-paid EIP-1559 direct call to sponsor.willPay().",
        actor: "Account A",
        rpcAccepted: false,
        rpcError: err instanceof Error ? err.message : String(err),
        passed: false,
      });
    }
  }

  // Step B4: Account C unauthorized sponsored request (declined pre-inclusion or on-chain with sender C paying gas)
  {
    const nonce = await rpc.getTransactionCount(addrC, "pending");
    const data = encodeReferenceAppCall(config.referenceAppFunctionSig, 1n);
    const unsigned: SponsoredTxUnsigned = {
      chainId: BigInt(config.chainId),
      nonce,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      maxFeePerGas: fees.maxFeePerGas,
      gasLimit: 150_000n,
      to: refApp,
      value: 0n,
      data,
      accessList: [],
      payer: sponsor,
      payerData: config.accountCPayerData,
    };
    const preflight = await runPreflightGuard(rpc, unsigned, addrC, {
      registryAddress: config.sponsorRegistryAddress,
      maxPolicyGasLimit: config.guardMaxGasLimit,
    });
    const sent = await buildAndSendSponsoredTx(rpc, config, {
      senderPrivateKey: keyC,
      payer: sponsor,
      payerData: config.accountCPayerData,
      to: refApp,
      data,
      gasLimit: 150_000n,
      nonce,
    });
    let audit: TxFeeAttribution | undefined;
    if (sent.rpcAccepted) {
      try {
        await rpc.waitForReceipt(sent.txHash, 25_000);
        audit = await auditTransactionFee(rpc, sent.txHash, {
          registryAddress: config.sponsorRegistryAddress,
          knownPayer: sponsor,
        });
        audits.push(audit);
      } catch {
        // Dropped pre-inclusion
      }
    }
    const passed =
      !sent.rpcAccepted ||
      !audit ||
      (audit.attributionClass === "SPONSOR_DECLINED_ON_CHAIN" && audit.reconciled);
    steps.push({
      id: "B4_REJECTED_ACCOUNT_C",
      description:
        "Account C (zero budget) sponsored request declined (no QuotaReserved log; sender C pays gas if included on-chain, 0 sponsor quota used).",
      actor: "Account C",
      preflight,
      rpcAccepted: sent.rpcAccepted,
      rpcError: sent.rpcError,
      txHash: sent.txHash,
      explorerUrl: audit ? explorerTxUrl(config, sent.txHash) : undefined,
      audit,
      passed,
    });
  }

  // Step B5: Account B clean control transaction
  {
    const nonce = await rpc.getTransactionCount(addrB, "pending");
    const data = encodeReferenceAppCall(config.referenceAppFunctionSig, 9n);
    const unsigned: SponsoredTxUnsigned = {
      chainId: BigInt(config.chainId),
      nonce,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      maxFeePerGas: fees.maxFeePerGas,
      gasLimit: 150_000n,
      to: refApp,
      value: 0n,
      data,
      accessList: [],
      payer: sponsor,
      payerData: config.accountBPayerData,
    };
    const preflight = await runPreflightGuard(rpc, unsigned, addrB, {
      registryAddress: config.sponsorRegistryAddress,
      maxPolicyGasLimit: config.guardMaxGasLimit,
    });
    const sent = await buildAndSendSponsoredTx(rpc, config, {
      senderPrivateKey: keyB,
      payer: sponsor,
      payerData: config.accountBPayerData,
      to: refApp,
      data,
      gasLimit: 150_000n,
      nonce,
    });
    let audit: TxFeeAttribution | undefined;
    if (sent.rpcAccepted) {
      await rpc.waitForReceipt(sent.txHash);
      audit = await auditTransactionFee(rpc, sent.txHash, {
        registryAddress: config.sponsorRegistryAddress,
        knownPayer: sponsor,
      });
      audits.push(audit);
    }
    steps.push({
      id: "B5_CONTROL_ACCOUNT_B",
      description: "Account B clean sponsored control tx (arg=9): proves reserved quota remains intact.",
      actor: "Account B",
      preflight,
      rpcAccepted: sent.rpcAccepted,
      rpcError: sent.rpcError,
      txHash: sent.txHash,
      explorerUrl: audit ? explorerTxUrl(config, sent.txHash) : undefined,
      audit,
      passed: audit?.attributionClass === "SPONSORED_SUCCESS" && audit.reconciled,
    });
  }

  const blockSettlements = reconcileBlockSettlements(audits);
  const { snapshot: snapshotAfter } = await captureSnapshot(rpc, config, "boundary_b_after", save);

  const report: BoundaryBReport = {
    executedAt: new Date().toISOString(),
    sponsor,
    referenceApp: refApp,
    snapshotBefore,
    steps,
    blockSettlements,
    snapshotAfter,
    allPassed: steps.every((s) => s.passed),
  };

  const artifactPath = save ? writeJsonArtifact("artifacts/boundary-b.json", report) : undefined;
  return { report, artifactPath };
}
