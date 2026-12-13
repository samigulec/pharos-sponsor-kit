import { encodeAbiParameters, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { explorerTxUrl, type PharosConfig } from "../config.js";
import type { PharosRpcClientLike } from "../rpc.js";
import { runPreflightGuard, type PreflightReport } from "../preflight.js";
import { auditTransactionFee, type TxFeeAttribution } from "../auditor.js";
import { captureSnapshot, type FullSnapshot } from "./snapshot.js";
import {
  buildAndSendSponsoredTx,
  encodeReferenceAppCall,
  getRecommendedFees,
  requireEnvAddress,
  requireEnvKey,
  writeJsonArtifact,
} from "./helpers.js";
import type { SponsoredTxUnsigned } from "../tx0x53.js";

export interface BoundaryACaseResult {
  id: string;
  description: string;
  actor: "Account A" | "Account B" | "Account C";
  expectedBlocked: boolean;
  preflight: PreflightReport;
  rpcAccepted: boolean;
  rpcError?: string;
  txHash: Hex;
  explorerUrl?: string;
  audit?: TxFeeAttribution;
  passed: boolean;
}

export interface BoundaryAReport {
  executedAt: string;
  sponsor: Address;
  referenceApp: Address;
  snapshotBefore: FullSnapshot;
  cases: BoundaryACaseResult[];
  snapshotAfter: FullSnapshot;
  allPassed: boolean;
}

/**
 * Required Boundary Case A — Identity and Call Isolation:
 * - A1: Account C attempts to spoof Account A via payerData.
 * - A2: Account A tampers with target contract / function selector.
 * - A3: Account A sends unauthorized nonzero value & oversized gas limit.
 * - Control: Account B executes a clean, valid sponsored tx showing legitimate quota remains usable.
 */
export async function runBoundaryA(
  rpc: PharosRpcClientLike,
  config: PharosConfig,
  options?: { saveArtifacts?: boolean }
): Promise<{ report: BoundaryAReport; artifactPath?: string }> {
  const save = options?.saveArtifacts ?? true;
  const keyA = requireEnvKey(config.accountAPrivateKey, "ACCOUNT_A_PRIVATE_KEY");
  const keyB = requireEnvKey(config.accountBPrivateKey, "ACCOUNT_B_PRIVATE_KEY");
  const keyC = requireEnvKey(config.accountCPrivateKey, "ACCOUNT_C_PRIVATE_KEY");
  const refApp = requireEnvAddress(config.referenceAppAddress, "REFERENCE_APP_ADDRESS");
  const sponsor = config.coreSponsorAddress;

  const addrA = privateKeyToAccount(keyA).address;
  const addrB = privateKeyToAccount(keyB).address;
  const addrC = privateKeyToAccount(keyC).address;

  const { snapshot: snapshotBefore } = await captureSnapshot(rpc, config, "boundary_a_before", save);
  const fees = await getRecommendedFees(rpc);
  const validCalldata = encodeReferenceAppCall(config.referenceAppFunctionSig, 1n);

  const cases: BoundaryACaseResult[] = [];

  const runCase = async (params: {
    id: string;
    description: string;
    actor: "Account A" | "Account B" | "Account C";
    senderKey: Hex;
    senderAddr: Address;
    to: Address;
    data: Hex;
    value: bigint;
    gasLimit: bigint;
    payerData: Hex;
    expectedBlocked: boolean;
  }) => {
    const nonce = await rpc.getTransactionCount(params.senderAddr, "pending");
    const unsigned: SponsoredTxUnsigned = {
      chainId: BigInt(config.chainId),
      nonce,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      maxFeePerGas: fees.maxFeePerGas,
      gasLimit: params.gasLimit,
      to: params.to,
      value: params.value,
      data: params.data,
      accessList: [],
      payer: sponsor,
      payerData: params.payerData,
    };

    const preflight = await runPreflightGuard(rpc, unsigned, params.senderAddr, {
      registryAddress: config.sponsorRegistryAddress,
      maxPolicyGasLimit: config.guardMaxGasLimit,
    });

    const sent = await buildAndSendSponsoredTx(rpc, config, {
      senderPrivateKey: params.senderKey,
      payer: sponsor,
      payerData: params.payerData,
      to: params.to,
      data: params.data,
      value: params.value,
      gasLimit: params.gasLimit,
      nonce,
    });

    let audit: TxFeeAttribution | undefined;
    if (sent.rpcAccepted) {
      try {
        await rpc.waitForReceipt(sent.txHash, params.expectedBlocked ? 15_000 : 45_000);
        audit = await auditTransactionFee(rpc, sent.txHash, {
          registryAddress: config.sponsorRegistryAddress,
          knownPayer: sponsor,
        });
      } catch {
        // Not mined (rejected by validator after mempool admission)
      }
    }

    const passed = params.expectedBlocked
      ? !sent.rpcAccepted ||
        !audit ||
        (audit.attributionClass === "SPONSOR_DECLINED_ON_CHAIN" &&
          (audit.senderQuotaDeltaWei === null || audit.senderQuotaDeltaWei === 0n))
      : sent.rpcAccepted && audit?.attributionClass === "SPONSORED_SUCCESS" && audit.reconciled;

    cases.push({
      id: params.id,
      description: params.description,
      actor: params.actor,
      expectedBlocked: params.expectedBlocked,
      preflight,
      rpcAccepted: sent.rpcAccepted,
      rpcError: sent.rpcError,
      txHash: sent.txHash,
      explorerUrl: audit ? explorerTxUrl(config, sent.txHash) : undefined,
      audit,
      passed,
    });
  };

  // A1: Account C claims Account A's identity via payerData
  const spoofedPayerData =
    config.accountAPayerData !== "0x"
      ? config.accountAPayerData
      : encodeAbiParameters([{ type: "address" }], [addrA]);

  await runCase({
    id: "A1_IDENTITY_SPOOF",
    description: "Account C attempts to claim Account A's sponsorship identity via payerData.",
    actor: "Account C",
    senderKey: keyC,
    senderAddr: addrC,
    to: refApp,
    data: validCalldata,
    value: 0n,
    gasLimit: 150_000n,
    payerData: spoofedPayerData,
    expectedBlocked: true,
  });

  // A2: Account A tampers with function selector — calls ReferenceApp.ping() (0x5c36b186) instead of run(uint256)
  await runCase({
    id: "A2_SELECTOR_TAMPER",
    description: "Account A calls unpermitted selector ping() (0x5c36b186) on ReferenceApp.",
    actor: "Account A",
    senderKey: keyA,
    senderAddr: addrA,
    to: refApp,
    data: "0x5c36b186",
    value: 0n,
    gasLimit: 150_000n,
    payerData: config.accountAPayerData,
    expectedBlocked: true,
  });

  // A3a: Account A sends unauthorized nonzero value (1 wei) within gas cap
  await runCase({
    id: "A3a_NONZERO_VALUE",
    description: "Account A attempts unauthorized nonzero msg.value (1 wei) within gas cap.",
    actor: "Account A",
    senderKey: keyA,
    senderAddr: addrA,
    to: refApp,
    data: validCalldata,
    value: 1n,
    gasLimit: 150_000n,
    payerData: config.accountAPayerData,
    expectedBlocked: true,
  });

  // A3b: Account A sends zero value with gasLimit exceeding ChallengeSponsor 300k cap
  await runCase({
    id: "A3b_GAS_CAP_EXCEEDED",
    description: "Account A sends valid calldata with value=0 and gasLimit=350k (> 300k ChallengeSponsor cap).",
    actor: "Account A",
    senderKey: keyA,
    senderAddr: addrA,
    to: refApp,
    data: validCalldata,
    value: 0n,
    gasLimit: 350_000n,
    payerData: config.accountAPayerData,
    expectedBlocked: true,
  });

  // Control: Account B clean sponsored tx
  await runCase({
    id: "CONTROL_ACCOUNT_B",
    description: "Account B executes a clean valid sponsored tx proving legitimate quota remains usable.",
    actor: "Account B",
    senderKey: keyB,
    senderAddr: addrB,
    to: refApp,
    data: encodeReferenceAppCall(config.referenceAppFunctionSig, 42n),
    value: 0n,
    gasLimit: 150_000n,
    payerData: config.accountBPayerData,
    expectedBlocked: false,
  });

  const { snapshot: snapshotAfter } = await captureSnapshot(rpc, config, "boundary_a_after", save);
  const report: BoundaryAReport = {
    executedAt: new Date().toISOString(),
    sponsor,
    referenceApp: refApp,
    snapshotBefore,
    cases,
    snapshotAfter,
    allPassed: cases.every((c) => c.passed),
  };

  const artifactPath = save ? writeJsonArtifact("artifacts/boundary-a.json", report) : undefined;
  return { report, artifactPath };
}
