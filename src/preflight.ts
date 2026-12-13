import { decodeErrorResult, formatEther, parseAbi, size, type Address, type Hex } from "viem";
import type { ChallengePolicyPreview, PharosRpcClientLike, VaultState } from "./rpc.js";
import {
  UINT256_MAX,
  buildPaymentContext,
  estimateSponsoredIntrinsicGas,
  recoverEoaPayer,
  recoverSponsoredSender,
  validateUnsignedFields,
  type SponsoredTxSigned,
  type SponsoredTxUnsigned,
} from "./tx0x53.js";

export type CheckSeverity = "PASS" | "WARN" | "BLOCK";

export interface GuardCheck {
  code: string;
  severity: CheckSeverity;
  message: string;
  details?: Record<string, unknown>;
}

export interface PreflightOptions {
  registryAddress: Address;
  /** Optional policy cap to warn/block inflated gasLimit values. */
  maxPolicyGasLimit?: bigint;
  /** Optional payer max_gasprice (P) to compute exact water level W = min(M*G*P, 2^256-1). */
  payerMaxGasPrice?: bigint;
  /** Chain M parameter (max tx count per block) for water-level check. */
  blockMaxTxCount?: bigint;
  /** Chain G parameter (max gas limit per tx) for water-level check. */
  blockMaxGasLimit?: bigint;
  /** Minimum headroom ratio (lockedBalance / waterLevel) before WARN. */
  waterLevelWarnRatio?: number;
}

export interface PreflightReport {
  verdict: CheckSeverity;
  sender: Address;
  payer: Address;
  payerKind: "EOA" | "CONTRACT";
  intrinsicGas: bigint;
  willPayEstimatedGas?: bigint;
  bodyEstimatedGas?: bigint;
  recommendedGasLimit?: bigint;
  vault?: VaultState;
  policyPreview?: ChallengePolicyPreview;
  checks: GuardCheck[];
  protocolNote: string;
}

const STANDARD_ERRORS_ABI = parseAbi([
  "error Error(string)",
  "error Panic(uint256)",
  "error ZeroNotAllowed()",
  "error ZeroInput()",
]);

export function decodeRevertReason(errorData?: Hex, fallbackMessage?: string): string {
  if (errorData && errorData !== "0x" && size(errorData) >= 4) {
    try {
      const decoded = decodeErrorResult({ abi: STANDARD_ERRORS_ABI, data: errorData });
      if (decoded.errorName === "Error" && decoded.args?.[0]) {
        return `Error("${String(decoded.args[0])}")`;
      }
      if (decoded.errorName === "Panic" && decoded.args?.[0] !== undefined) {
        return `Panic(0x${BigInt(decoded.args[0] as bigint).toString(16)})`;
      }
      return `${decoded.errorName}(${(decoded.args ?? []).map(String).join(", ")})`;
    } catch {
      const selector = errorData.slice(0, 10);
      return `CustomError(${selector}) raw=${errorData}`;
    }
  }
  return fallbackMessage || "execution reverted without reason data";
}

/**
 * Compute SponsorRegistry water level: W = min(M * G * P, 2^256 - 1) without overflow.
 */
export function computeWaterLevel(
  blockMaxTxCount: bigint,
  blockMaxGasLimit: bigint,
  payerMaxGasPrice: bigint
): bigint {
  if (blockMaxTxCount <= 0n || blockMaxGasLimit <= 0n || payerMaxGasPrice <= 0n) {
    return 0n;
  }
  const prod = blockMaxTxCount * blockMaxGasLimit * payerMaxGasPrice;
  return prod > UINT256_MAX ? UINT256_MAX : prod;
}

/**
 * Track 2 Preflight Guard:
 * Evaluates a Pharos 0x53 sponsored transaction BEFORE broadcast to catch:
 * - Invalid 0x53 field bounds / signatures
 * - Insufficient gas limit or inflated gas limit locking sponsor budgets
 * - SponsorRegistry vault funding issues (paused, pending withdrawal, water level)
 * - Contract payer `willPay(PaymentContext)` rejections or non-canonical return values
 * - Application-level reverts in the target call (which would otherwise pass `willPay` and burn sponsor quota!)
 */
export async function runPreflightGuard(
  rpc: PharosRpcClientLike,
  tx: SponsoredTxUnsigned | SponsoredTxSigned,
  sender: Address,
  options: PreflightOptions
): Promise<PreflightReport> {
  const checks: GuardCheck[] = [];
  const push = (code: string, severity: CheckSeverity, message: string, details?: Record<string, unknown>) => {
    checks.push({ code, severity, message, details });
  };

  // 1. Structural & bounds validation
  try {
    validateUnsignedFields(tx);
    push("STRUCTURAL_VALID", "PASS", "0x53 transaction fields satisfy uint64/uint256/payer constraints.");
  } catch (err) {
    push(
      "STRUCTURAL_INVALID",
      "BLOCK",
      `0x53 payload validation failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return finalizeReport(sender, tx.payer, "CONTRACT", 0n, checks);
  }

  // Verify sender signature if signed
  if ("yParity" in tx && "r" in tx && "s" in tx) {
    try {
      const recovered = await recoverSponsoredSender(tx);
      if (recovered.toLowerCase() !== sender.toLowerCase()) {
        push(
          "SENDER_SIG_MISMATCH",
          "BLOCK",
          `Recovered sender ${recovered} does not match expected sender ${sender}.`
        );
      } else {
        push("SENDER_SIG_VALID", "PASS", `Sender ECDSA signature valid (low-s, recovers to ${recovered}).`);
      }
    } catch (err) {
      push(
        "SENDER_SIG_INVALID",
        "BLOCK",
        `Invalid sender signature: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // 2. Chain context, intrinsic gas & fee floor
  const intrinsicGas = estimateSponsoredIntrinsicGas(tx);
  const [chainId, latestBlock, senderNonce, senderBalance, senderCode, payerCode] = await Promise.all([
    rpc.getChainId(),
    rpc.getBlock("latest"),
    rpc.getTransactionCount(sender, "latest"),
    rpc.getBalance(sender, "latest"),
    rpc.getCode(sender, "latest"),
    rpc.getCode(tx.payer, "latest"),
  ]);

  const payerKind: "EOA" | "CONTRACT" = payerCode !== "0x" && payerCode.length > 2 ? "CONTRACT" : "EOA";

  if (tx.chainId !== chainId) {
    push(
      "CHAIN_ID_MISMATCH",
      "BLOCK",
      `Transaction chainId (${tx.chainId}) does not match RPC chainId (${chainId}).`
    );
  } else {
    push("CHAIN_ID_OK", "PASS", `Chain ID matches Atlantic Testnet (${chainId}).`);
  }

  if (tx.nonce !== senderNonce) {
    push(
      "NONCE_MISMATCH",
      tx.nonce < senderNonce ? "BLOCK" : "WARN",
      `Transaction nonce (${tx.nonce}) differs from latest on-chain sender nonce (${senderNonce}).`,
      { txNonce: tx.nonce.toString(), onChainNonce: senderNonce.toString() }
    );
  } else {
    push("NONCE_OK", "PASS", `Sender nonce (${tx.nonce}) matches on-chain state.`);
  }

  if (senderCode !== "0x" && senderCode.length > 2 && !senderCode.toLowerCase().startsWith("0xef0100")) {
    push(
      "SENDER_HAS_NON_DELEGATION_CODE",
      "BLOCK",
      "Per Pharos 0x53 EIP, sender must have empty code or EIP-7702 delegation code."
    );
  }

  // Pharos Atlantic rejects unactivated (0-balance, 0-nonce) senders with errcode 80004 (INVALID_ACCOUNT_ADDRESS)
  if (senderBalance === 0n && senderNonce === 0n) {
    push(
      "SENDER_NOT_ACTIVATED",
      "BLOCK",
      "Sender has 0 PHRS balance and nonce=0 (unactivated account). Pharos Atlantic rejects unactivated senders with errcode 80004 (INVALID_ACCOUNT_ADDRESS); activate once on-chain first."
    );
  } else {
    push("SENDER_ACTIVATED", "PASS", `Sender account is activated on-chain (nonce=${senderNonce}, balance=${formatEther(senderBalance)} PHRS).`);
  }

  if (tx.value > senderBalance) {
    push(
      "SENDER_INSUFFICIENT_VALUE_BALANCE",
      "BLOCK",
      `Sender ordinary balance (${formatEther(senderBalance)} PHRS) cannot cover msg.value (${formatEther(tx.value)} PHRS). Gas is paid by sponsor, but value comes from sender.`
    );
  } else {
    push("SENDER_VALUE_BALANCE_OK", "PASS", `Sender balance covers msg.value (${formatEther(tx.value)} PHRS).`);
  }

  if (tx.maxFeePerGas < latestBlock.baseFeePerGas) {
    push(
      "MAX_FEE_BELOW_BASE_FEE",
      "BLOCK",
      `maxFeePerGas (${tx.maxFeePerGas}) is below current block baseFeePerGas (${latestBlock.baseFeePerGas}).`
    );
  } else {
    push(
      "FEE_FLOOR_OK",
      "PASS",
      `maxFeePerGas (${tx.maxFeePerGas}) >= baseFeePerGas (${latestBlock.baseFeePerGas}) and >= maxPriorityFeePerGas (${tx.maxPriorityFeePerGas}).`
    );
  }

  if (tx.gasLimit < intrinsicGas) {
    push(
      "GAS_LIMIT_BELOW_INTRINSIC",
      "BLOCK",
      `gasLimit (${tx.gasLimit}) is below intrinsic gas (${intrinsicGas}, including payer_data calldata cost).`
    );
  } else {
    push("INTRINSIC_GAS_OK", "PASS", `gasLimit (${tx.gasLimit}) covers intrinsic gas (${intrinsicGas}).`);
  }

  const protocolMaxGasLimit = options.blockMaxGasLimit ?? 20_000_000n;
  if (tx.gasLimit > protocolMaxGasLimit) {
    push(
      "GAS_LIMIT_EXCEEDS_PROTOCOL_CAP",
      "BLOCK",
      `gasLimit (${tx.gasLimit}) exceeds Atlantic Testnet per-tx protocol cap (${protocolMaxGasLimit}). RPC rejects with INVALID_PARAMS: gas limit exceeded ${protocolMaxGasLimit}.`
    );
  } else if (options.maxPolicyGasLimit !== undefined && tx.gasLimit > options.maxPolicyGasLimit) {
    push(
      "GAS_LIMIT_INFLATED",
      "WARN",
      `gasLimit (${tx.gasLimit}) exceeds guard policy threshold (${options.maxPolicyGasLimit}). Oversized gas limits risk locking or draining sponsor budgets.`
    );
  }

  // 3. SponsorRegistry vault funding check
  const vault = await rpc.getVaultState(options.registryAddress, tx.payer, "latest");
  if (vault.registryPaused) {
    push("REGISTRY_PAUSED", "BLOCK", `SponsorRegistry (${vault.registryAddress}) is currently paused.`);
  }
  if (vault.withdrawPendingAmount > 0n) {
    push(
      "VAULT_WITHDRAWAL_PENDING",
      "BLOCK",
      `Payer vault has withdraw_pending_amount=${formatEther(vault.withdrawPendingAmount)} PHRS. Per Pharos 0x53 spec, any pending withdrawal disqualifies sponsorship.`
    );
  } else if (vault.lockedBalance === 0n) {
    push(
      "VAULT_EMPTY",
      "BLOCK",
      `Payer ${tx.payer} has 0 locked PHRS in SponsorRegistry (${vault.registryAddress}).`
    );
  } else {
    push(
      "VAULT_FUNDED",
      "PASS",
      `SponsorRegistry vault locked balance is ${formatEther(vault.lockedBalance)} PHRS with 0 pending withdrawals.`,
      { lockedBalanceWei: vault.lockedBalance.toString() }
    );
  }

  const effectivePayerMaxGasPrice = options.payerMaxGasPrice ?? vault.maxGasPriceWei;
  if (effectivePayerMaxGasPrice !== undefined && effectivePayerMaxGasPrice > 0n) {
    if (tx.maxFeePerGas > effectivePayerMaxGasPrice) {
      push(
        "MAX_FEE_EXCEEDS_PAYER_CAP",
        "BLOCK",
        `tx.maxFeePerGas (${tx.maxFeePerGas}) exceeds vault max_gasprice (${effectivePayerMaxGasPrice}).`
      );
    }
    const M = options.blockMaxTxCount ?? 1_000n;
    const G = options.blockMaxGasLimit ?? 20_000_000n;
    const waterLevel = computeWaterLevel(M, G, effectivePayerMaxGasPrice);
    if (waterLevel > 0n && vault.lockedBalance < waterLevel) {
      push(
        "VAULT_BELOW_WATER_LEVEL",
        "BLOCK",
        `Vault lockedBalance (${formatEther(vault.lockedBalance)} PHRS) is below water level W=${formatEther(waterLevel)} PHRS.`
      );
    } else if (waterLevel > 0n) {
      const ratio = Number(vault.lockedBalance) / Number(waterLevel);
      const warnRatio = options.waterLevelWarnRatio ?? 1.25;
      if (ratio < warnRatio) {
        push(
          "VAULT_LOW_HEADROOM",
          "WARN",
          `Vault headroom ratio (${ratio.toFixed(2)}x) is below warning threshold (${warnRatio}x).`
        );
      }
    }
  }

  // 4. Payer authorization check (EOA vs Contract willPay + optional ChallengeSponsor checkPayment)
  let willPayEstimatedGas: bigint | undefined;
  let policyPreview: ChallengePolicyPreview | undefined;
  if (payerKind === "EOA") {
    try {
      const recoveredPayer = await recoverEoaPayer(tx, sender);
      if (recoveredPayer.toLowerCase() !== tx.payer.toLowerCase()) {
        push(
          "EOA_PAYER_SIG_MISMATCH",
          "BLOCK",
          `EOA payer_data signature recovers to ${recoveredPayer}, expected ${tx.payer}.`
        );
      } else {
        push("EOA_PAYER_SIG_VALID", "PASS", `EOA payer 65-byte authorization signature verified for ${recoveredPayer}.`);
      }
    } catch (err) {
      push(
        "EOA_PAYER_SIG_INVALID",
        "BLOCK",
        `Invalid EOA payer_data signature: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    const ctx = buildPaymentContext(tx, sender);
    const [sim, preview, contractGasCap] = await Promise.all([
      rpc.simulateWillPay(tx.payer, ctx, "latest"),
      rpc.tryCheckChallengePayment ? rpc.tryCheckChallengePayment(tx.payer, ctx, "latest") : Promise.resolve(null),
      rpc.tryReadMaxGasLimitPerTx ? rpc.tryReadMaxGasLimitPerTx(tx.payer, "latest") : Promise.resolve(null),
    ]);
    if (preview) {
      policyPreview = preview;
      push(
        preview.approved ? "POLICY_PREVIEW_APPROVED" : `POLICY_PREVIEW_${preview.decisionName.toUpperCase()}`,
        preview.approved ? "PASS" : "BLOCK",
        `Sponsor checkPayment() => ${preview.decisionName} (reserve=${formatEther(preview.reserveWei)} PROS, available=${formatEther(preview.remainingWei)} PROS).`,
        {
          decision: preview.decisionName,
          reserveWei: preview.reserveWei.toString(),
          remainingWei: preview.remainingWei.toString(),
        }
      );
    }
    if (contractGasCap !== null && tx.gasLimit > contractGasCap) {
      push(
        "GAS_LIMIT_EXCEEDS_SPONSOR_CAP",
        "BLOCK",
        `gasLimit (${tx.gasLimit}) exceeds sponsor maxGasLimitPerTx (${contractGasCap}).`
      );
    }
    willPayEstimatedGas = sim.estimatedGas;
    if (!sim.call.ok) {
      const reason = decodeRevertReason(sim.call.errorData, sim.call.errorMessage);
      push(
        "WILL_PAY_REVERTED",
        "BLOCK",
        `Contract payer willPay(PaymentContext) reverted during preflight: ${reason}`
      );
    } else if (sim.canonicalTrue) {
      push(
        "WILL_PAY_APPROVED",
        "PASS",
        `Contract payer willPay(PaymentContext) returned canonical true (0x...01).`,
        willPayEstimatedGas ? { willPayEstimatedGas: willPayEstimatedGas.toString() } : undefined
      );
    } else if (sim.canonicalFalse) {
      push(
        "WILL_PAY_REJECTED",
        "BLOCK",
        policyPreview
          ? `Contract payer willPay(PaymentContext) returned false (checkPayment reason: ${policyPreview.decisionName}).`
          : `Contract payer willPay(PaymentContext) returned false (policy rejected sender/target/selector/quota/gas/payerData).`
      );
    } else {
      push(
        "WILL_PAY_MALFORMED_RETURN",
        "BLOCK",
        `Contract payer willPay(PaymentContext) returned non-canonical data (${sim.call.data ?? "0x"}). Protocol requires exact 32-byte ABI true.`
      );
    }
  }

  // 5. Execution body simulation (catch avoidable app-level reverts BEFORE burning sponsor quota!)
  let bodyEstimatedGas: bigint | undefined;
  if (tx.to !== null) {
    const bodyCall = await rpc.call(
      {
        from: sender,
        to: tx.to,
        data: tx.data,
        value: tx.value,
      },
      "latest"
    );
    if (!bodyCall.ok) {
      const reason = decodeRevertReason(bodyCall.errorData, bodyCall.errorMessage);
      push(
        "BODY_REVERT_RISK",
        "BLOCK",
        `Target call reverted in preflight (${reason}). Broadcasting would pass willPay and STILL consume sponsor quota and gas!`,
        { to: tx.to, selector: tx.data.slice(0, 10), revertReason: reason }
      );
    } else {
      push("BODY_SIMULATION_OK", "PASS", `Target execution body succeeded in eth_call simulation.`);
      try {
        bodyEstimatedGas = await rpc.estimateGas({
          from: sender,
          to: tx.to,
          data: tx.data,
          value: tx.value,
        });
      } catch {
        // Fallback if estimateGas is restricted
      }
    }
  } else {
    push(
      "CONTRACT_CREATION_TX",
      "WARN",
      "Transaction has empty `to` (contract creation). Verify sponsor policy explicitly allows deployment."
    );
  }

  // 6. Gas sizing check (intrinsic + willPay overhead + body execution)
  let recommendedGasLimit: bigint | undefined;
  if (bodyEstimatedGas !== undefined) {
    // bodyEstimatedGas already includes base 21k + body calldata, so add payer_data delta + willPay overhead + 20% buffer
    const payerDataOverhead = estimateSponsoredIntrinsicGas({
      to: tx.to,
      data: "0x",
      payerData: tx.payerData,
    }) - (tx.to === null ? 53_000n : 21_000n);
    const authOverhead = willPayEstimatedGas ?? (payerKind === "CONTRACT" ? 50_000n : 0n);
    const rawNeeded = bodyEstimatedGas + payerDataOverhead + authOverhead;
    recommendedGasLimit = (rawNeeded * 120n) / 100n;

    if (tx.gasLimit < rawNeeded) {
      push(
        "GAS_LIMIT_UNDERSIZED",
        "BLOCK",
        `gasLimit (${tx.gasLimit}) is below estimated total requirement (${rawNeeded} = body ${bodyEstimatedGas} + auth ${authOverhead} + payerData ${payerDataOverhead}). Recommended with 20% safety buffer: ${recommendedGasLimit}.`,
        {
          gasLimit: tx.gasLimit.toString(),
          rawNeeded: rawNeeded.toString(),
          recommendedGasLimit: recommendedGasLimit.toString(),
        }
      );
    } else {
      push(
        "GAS_SIZING_OK",
        "PASS",
        `gasLimit (${tx.gasLimit}) safely covers estimated total execution (${rawNeeded}; recommended ${recommendedGasLimit}).`
      );
    }
  }

  return finalizeReport(
    sender,
    tx.payer,
    payerKind,
    intrinsicGas,
    checks,
    vault,
    willPayEstimatedGas,
    bodyEstimatedGas,
    recommendedGasLimit,
    policyPreview
  );
}

function finalizeReport(
  sender: Address,
  payer: Address,
  payerKind: "EOA" | "CONTRACT",
  intrinsicGas: bigint,
  checks: GuardCheck[],
  vault?: VaultState,
  willPayEstimatedGas?: bigint,
  bodyEstimatedGas?: bigint,
  recommendedGasLimit?: bigint,
  policyPreview?: ChallengePolicyPreview
): PreflightReport {
  let verdict: CheckSeverity = "PASS";
  if (checks.some((c) => c.severity === "BLOCK")) {
    verdict = "BLOCK";
  } else if (checks.some((c) => c.severity === "WARN")) {
    verdict = "WARN";
  }

  return {
    verdict,
    sender,
    payer,
    payerKind,
    intrinsicGas,
    willPayEstimatedGas,
    bodyEstimatedGas,
    recommendedGasLimit,
    vault,
    policyPreview,
    checks,
    protocolNote:
      "Preflight checks reduce avoidable failures before broadcast, but do not alter the Pharos protocol rule that any included 0x53 application revert still consumes sponsor quota and charges gas to the payer.",
  };
}
