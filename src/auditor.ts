import {
  decodeAbiParameters,
  formatEther,
  getAddress,
  hexToBigInt,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import type { PharosRpcClientLike, RpcLog, RpcReceipt, RpcTransaction } from "./rpc.js";

/** Observed FaucetSponsor willPay authorization log topic0 on Pharos Atlantic Testnet. */
export const FAUCET_SPONSOR_AUTH_TOPIC: Hex =
  "0x7aeb3a6fc5527c1e9210b99d13a68b8456610b8d2d24aa64cf8ae060a911f372";

/** ChallengeSponsor QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei). */
export const CHALLENGE_QUOTA_RESERVED_TOPIC: Hex = keccak256(
  toBytes("QuotaReserved(address,uint64,uint256,uint256)")
);

export interface DecodedAuthLog {
  contract: Address;
  logIndex: number;
  kind: "CHALLENGE_QUOTA_RESERVED" | "FAUCET_SPONSOR_ALLOWANCE" | "PAYER_CUSTOM_LOG";
  sender?: Address;
  nonce?: bigint;
  period?: bigint;
  spentBeforeWei?: bigint;
  reservedCostWei?: bigint;
  remainingAllowanceWei?: bigint;
  topic0?: Hex;
}

export function decodePayerAuthLogs(logs: RpcLog[], payer: Address | null): DecodedAuthLog[] {
  if (!payer) return [];
  const target = payer.toLowerCase();
  const out: DecodedAuthLog[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== target) continue;
    const topic0 = log.topics[0]?.toLowerCase() as Hex | undefined;
    if (
      topic0 === CHALLENGE_QUOTA_RESERVED_TOPIC.toLowerCase() &&
      log.topics.length >= 3 &&
      log.data.length >= 130
    ) {
      try {
        const sender = getAddress(`0x${log.topics[1].slice(26)}`);
        const nonce = hexToBigInt(log.topics[2]);
        const [reservedCostWei, remainingAllowanceWei] = decodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }],
          log.data
        );
        out.push({
          contract: log.address,
          logIndex: log.logIndex,
          kind: "CHALLENGE_QUOTA_RESERVED",
          sender,
          nonce,
          reservedCostWei,
          remainingAllowanceWei,
          topic0,
        });
        continue;
      } catch {
        // Fall through
      }
    }
    if (
      topic0 === FAUCET_SPONSOR_AUTH_TOPIC &&
      log.topics.length >= 3 &&
      log.data.length >= 194
    ) {
      try {
        const sender = getAddress(`0x${log.topics[1].slice(26)}`);
        const period = hexToBigInt(log.topics[2]);
        const [spentBeforeWei, reservedCostWei, remainingAllowanceWei] = decodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
          log.data
        );
        out.push({
          contract: log.address,
          logIndex: log.logIndex,
          kind: "FAUCET_SPONSOR_ALLOWANCE",
          sender,
          period,
          spentBeforeWei,
          reservedCostWei,
          remainingAllowanceWei,
          topic0,
        });
        continue;
      } catch {
        // Fall through to generic payer log
      }
    }
    out.push({
      contract: log.address,
      logIndex: log.logIndex,
      kind: "PAYER_CUSTOM_LOG",
      topic0,
    });
  }
  return out;
}

export type FeeAttributionClass =
  | "SPONSORED_SUCCESS"
  | "SPONSORED_APP_REVERT"
  | "SPONSOR_DECLINED_ON_CHAIN"
  | "SELF_PAID_DIRECT"
  | "PENDING_OR_NOT_FOUND";

export interface TxFeeAttribution {
  txHash: Hex;
  txType: Hex;
  isSponsored0x53: boolean;
  status: 0 | 1 | null;
  blockNumber: bigint | null;
  transactionIndex: number | null;
  sender: Address;
  to: Address | null;
  valueWei: bigint;
  payer: Address | null;
  feeBearer: Address;
  feeBearerRole: "SPONSOR_VAULT" | "SENDER_EOA";
  attributionClass: FeeAttributionClass;
  gasUsed: bigint;
  effectiveGasPriceWei: bigint;
  feeOwedWei: bigint;
  senderBalanceBeforeWei: bigint | null;
  senderBalanceAfterWei: bigint | null;
  /** Positive means sender ordinary balance decreased (value + any sender-paid gas). */
  senderBalanceDecreaseWei: bigint | null;
  /** Gas component actually paid from sender's ordinary EOA balance. */
  senderPaidGasWei: bigint | null;
  vaultLockedBeforeWei: bigint | null;
  vaultLockedAfterWei: bigint | null;
  /** Total block-level SponsorRegistry locked-balance reduction for this payer in this block. */
  vaultBlockDebitWei: bigint | null;
  /** Per-sender sponsor budget/quota before and after this block (when readable). */
  senderQuotaBeforeWei: bigint | null;
  senderQuotaAfterWei: bigint | null;
  senderQuotaDeltaWei: bigint | null;
  /** Logs emitted by the payer contract (authorization frame) vs execution body. */
  payerLogCount: number;
  bodyLogCount: number;
  authorizationLogs: DecodedAuthLog[];
  /** True when sender paid 0 gas on a 0x53 tx OR sender paid >= feeOwed on a direct tx. */
  reconciled: boolean;
  explanation: string;
}

export interface BlockSettlementReconciliation {
  blockNumber: bigint;
  payer: Address;
  txCountInAudit: number;
  totalOwedWei: bigint;
  vaultPrevWei: bigint;
  vaultAfterWei: bigint;
  observedVaultDebitWei: bigint;
  /** Exact match or shared-vault note if other txs settled in the same block. */
  exactBlockMatch: boolean;
  note: string;
}

export function isSponsoredType(txType: Hex): boolean {
  return txType.toLowerCase() === "0x53";
}

/**
 * Pure block-level settlement formula from Pharos 0x53 EIP §Gas accounting step 6:
 * charged = min(owed, L_prev, L_final); finalLocked = L_final - charged
 */
export function computeBlockSettlement(
  lPrev: bigint,
  lFinalBeforeSettlement: bigint,
  owed: bigint
): { charged: bigint; lAfterSettlement: bigint; shortfall: bigint } {
  const minVal = (a: bigint, b: bigint) => (a < b ? a : b);
  const charged = minVal(owed, minVal(lPrev, lFinalBeforeSettlement));
  return {
    charged,
    lAfterSettlement: lFinalBeforeSettlement - charged,
    shortfall: owed - charged,
  };
}

/**
 * Track 2 Receipt Parser & Fee-Attribution Auditor:
 * Because Pharos 0x53 receipts intentionally omit `payer`, this reconciler joins:
 *   1. Transaction body (`type`, `from`, `payer`, `value`)
 *   2. Receipt (`status`, `gasUsed`, `effectiveGasPrice`, `blockNumber`, `transactionIndex`)
 *   3. Sender ordinary balance at block `N - 1` vs `N`
 *   4. SponsorRegistry `lockedBalanceOf(payer)` at block `N - 1` vs `N`
 */
export async function auditTransactionFee(
  rpc: PharosRpcClientLike,
  txHash: Hex,
  options: { registryAddress: Address; knownPayer?: Address }
): Promise<TxFeeAttribution> {
  const [tx, receipt] = await Promise.all([
    rpc.getTransactionByHash(txHash),
    rpc.getTransactionReceipt(txHash),
  ]);

  if (!tx || !receipt) {
    return {
      txHash,
      txType: tx?.type ?? "0x0",
      isSponsored0x53: tx ? isSponsoredType(tx.type) : false,
      status: null,
      blockNumber: null,
      transactionIndex: null,
      sender: tx?.from ?? "0x0000000000000000000000000000000000000000",
      to: tx?.to ?? null,
      valueWei: tx?.value ?? 0n,
      payer: tx?.payer ?? options.knownPayer ?? null,
      feeBearer: tx?.from ?? "0x0000000000000000000000000000000000000000",
      feeBearerRole: "SENDER_EOA",
      attributionClass: "PENDING_OR_NOT_FOUND",
      gasUsed: 0n,
      effectiveGasPriceWei: 0n,
      feeOwedWei: 0n,
      senderBalanceBeforeWei: null,
      senderBalanceAfterWei: null,
      senderBalanceDecreaseWei: null,
      senderPaidGasWei: null,
      vaultLockedBeforeWei: null,
      vaultLockedAfterWei: null,
      vaultBlockDebitWei: null,
      senderQuotaBeforeWei: null,
      senderQuotaAfterWei: null,
      senderQuotaDeltaWei: null,
      payerLogCount: 0,
      bodyLogCount: 0,
      authorizationLogs: [],
      reconciled: false,
      explanation: "Transaction or receipt not yet confirmed on-chain.",
    };
  }

  return reconcileConfirmedTx(rpc, tx, receipt, options);
}

async function reconcileConfirmedTx(
  rpc: PharosRpcClientLike,
  tx: RpcTransaction,
  receipt: RpcReceipt,
  options: { registryAddress: Address; knownPayer?: Address }
): Promise<TxFeeAttribution> {
  const sponsored = isSponsoredType(tx.type) || isSponsoredType(receipt.type);
  const payer = sponsored ? tx.payer ?? receipt.payer ?? options.knownPayer ?? null : null;
  const authorizationLogs = sponsored ? decodePayerAuthLogs(receipt.logs, payer) : [];
  const payerLogCount = authorizationLogs.length;
  const bodyLogCount = receipt.logs.length - payerLogCount;
  const feeOwedWei = receipt.gasUsed * receipt.effectiveGasPrice;
  const prevBlock = receipt.blockNumber > 0n ? receipt.blockNumber - 1n : 0n;

  const [senderBefore, senderAfter] = await Promise.all([
    rpc.getBalance(tx.from, prevBlock),
    rpc.getBalance(tx.from, receipt.blockNumber),
  ]);

  // Note: if tx reverted, value transfer is rolled back, so expected value debit is 0.
  const valueDebited = receipt.status === 1 ? tx.value : 0n;
  const senderBalanceDecreaseWei = senderBefore - senderAfter;
  const senderPaidGasWei = senderBalanceDecreaseWei - valueDebited;

  let vaultLockedBeforeWei: bigint | null = null;
  let vaultLockedAfterWei: bigint | null = null;
  let vaultBlockDebitWei: bigint | null = null;
  let senderQuotaBeforeWei: bigint | null = null;
  let senderQuotaAfterWei: bigint | null = null;
  let senderQuotaDeltaWei: bigint | null = null;

  if (sponsored && payer) {
    const [vBefore, vAfter, qBefore, qAfter] = await Promise.all([
      rpc.getVaultState(options.registryAddress, payer, prevBlock),
      rpc.getVaultState(options.registryAddress, payer, receipt.blockNumber),
      rpc.tryReadSponsorQuota(payer, tx.from, prevBlock),
      rpc.tryReadSponsorQuota(payer, tx.from, receipt.blockNumber),
    ]);
    vaultLockedBeforeWei = vBefore.lockedBalance;
    vaultLockedAfterWei = vAfter.lockedBalance;
    vaultBlockDebitWei = vBefore.lockedBalance - vAfter.lockedBalance;
    if (qBefore && qAfter) {
      senderQuotaBeforeWei = qBefore.value;
      senderQuotaAfterWei = qAfter.value;
      senderQuotaDeltaWei = qBefore.value - qAfter.value;
    }
  }

  if (sponsored) {
    // Distinguish Atlantic v0.19.0 on-chain sponsor decline (status=0, no payer auth log, sender paid gas, quota unchanged)
    // from an approved sponsored tx whose target reverted (status=0, payer auth log present, sender paid 0 gas, quota decremented).
    const sponsorDeclinedOnChain =
      receipt.status === 0 && senderPaidGasWei > 0n && payerLogCount === 0;

    if (sponsorDeclinedOnChain) {
      const reconciled = senderPaidGasWei >= feeOwedWei && (senderQuotaDeltaWei === null || senderQuotaDeltaWei === 0n);
      return {
        txHash: tx.hash,
        txType: receipt.type || tx.type,
        isSponsored0x53: true,
        status: receipt.status,
        blockNumber: receipt.blockNumber,
        transactionIndex: receipt.transactionIndex,
        sender: tx.from,
        to: tx.to,
        valueWei: tx.value,
        payer,
        feeBearer: tx.from,
        feeBearerRole: "SENDER_EOA",
        attributionClass: "SPONSOR_DECLINED_ON_CHAIN",
        gasUsed: receipt.gasUsed,
        effectiveGasPriceWei: receipt.effectiveGasPrice,
        feeOwedWei,
        senderBalanceBeforeWei: senderBefore,
        senderBalanceAfterWei: senderAfter,
        senderBalanceDecreaseWei,
        senderPaidGasWei,
        vaultLockedBeforeWei,
        vaultLockedAfterWei,
        vaultBlockDebitWei,
        senderQuotaBeforeWei,
        senderQuotaAfterWei,
        senderQuotaDeltaWei,
        payerLogCount,
        bodyLogCount,
        authorizationLogs,
        reconciled,
        explanation: `Sponsor ${payer ?? "(unspecified)"} DECLINED 0x53 tx on-chain (status=0, 0 payer auth logs, sender quota unchanged). Per Atlantic v0.19.0 rules, sender EOA ${tx.from} paid ${formatEther(senderPaidGasWei)} PROS gas directly.`,
      };
    }

    const attributionClass: FeeAttributionClass =
      receipt.status === 1 ? "SPONSORED_SUCCESS" : "SPONSORED_APP_REVERT";

    // On an approved 0x53 tx, sender's ordinary EOA balance pays 0 gas (assuming no other sender txs in same block).
    const senderPaidZeroGas = senderPaidGasWei === 0n;
    const vaultSettledAtLeastOwed =
      vaultBlockDebitWei === null ? true : vaultBlockDebitWei >= feeOwedWei;
    const reconciled = senderPaidZeroGas && vaultSettledAtLeastOwed;

    const baseDesc =
      receipt.status === 1
        ? `Sponsored 0x53 tx SUCCEEDED. Fee (${formatEther(feeOwedWei)} PROS) charged to payer vault ${payer ?? "(unspecified)"}, sender ordinary EOA paid ${formatEther(senderPaidGasWei)} PROS gas.`
        : `Sponsored 0x53 tx REVERTED at application level (status=0) AFTER willPay approval (${payerLogCount} payer auth log). Per Pharos 0x53 spec, payer vault ${payer ?? "(unspecified)"} STILL owes ${formatEther(feeOwedWei)} PROS and sponsor quota was consumed; sender ordinary EOA paid ${formatEther(senderPaidGasWei)} PROS gas.`;

    const settlementNote =
      vaultBlockDebitWei !== null
        ? vaultBlockDebitWei === feeOwedWei
          ? ` Exact block-level vault debit matched feeOwed (${formatEther(vaultBlockDebitWei)} PROS).`
          : ` Block-level vault debit was ${formatEther(vaultBlockDebitWei)} PROS (shared vault may include other txs in block ${receipt.blockNumber}).`
        : " Payer address not exposed by RPC; supply --payer for vault settlement cross-check.";

    return {
      txHash: tx.hash,
      txType: receipt.type || tx.type,
      isSponsored0x53: true,
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      transactionIndex: receipt.transactionIndex,
      sender: tx.from,
      to: tx.to,
      valueWei: tx.value,
      payer,
      feeBearer: payer ?? tx.from,
      feeBearerRole: "SPONSOR_VAULT",
      attributionClass,
      gasUsed: receipt.gasUsed,
      effectiveGasPriceWei: receipt.effectiveGasPrice,
      feeOwedWei,
      senderBalanceBeforeWei: senderBefore,
      senderBalanceAfterWei: senderAfter,
      senderBalanceDecreaseWei,
      senderPaidGasWei,
      vaultLockedBeforeWei,
      vaultLockedAfterWei,
      vaultBlockDebitWei,
      senderQuotaBeforeWei,
      senderQuotaAfterWei,
      senderQuotaDeltaWei,
      payerLogCount,
      bodyLogCount,
      authorizationLogs,
      reconciled,
      explanation: `${baseDesc}${settlementNote}`,
    };
  }

  // Self-paid direct EVM transaction (type 0x0 / 0x2)
  const reconciled = senderPaidGasWei >= feeOwedWei;
  return {
    txHash: tx.hash,
    txType: receipt.type || tx.type,
    isSponsored0x53: false,
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    transactionIndex: receipt.transactionIndex,
    sender: tx.from,
    to: tx.to,
    valueWei: tx.value,
    payer: null,
    feeBearer: tx.from,
    feeBearerRole: "SENDER_EOA",
    attributionClass: "SELF_PAID_DIRECT",
    gasUsed: receipt.gasUsed,
    effectiveGasPriceWei: receipt.effectiveGasPrice,
    feeOwedWei,
    senderBalanceBeforeWei: senderBefore,
    senderBalanceAfterWei: senderAfter,
    senderBalanceDecreaseWei,
    senderPaidGasWei,
    vaultLockedBeforeWei: null,
    vaultLockedAfterWei: null,
    vaultBlockDebitWei: null,
    senderQuotaBeforeWei: null,
    senderQuotaAfterWei: null,
    senderQuotaDeltaWei: null,
    payerLogCount: 0,
    bodyLogCount: receipt.logs.length,
    authorizationLogs: [],
    reconciled,
    explanation: `Self-paid direct transaction (type ${receipt.type || tx.type}, status=${receipt.status}). Sender EOA ${tx.from} directly paid ${formatEther(feeOwedWei)} PHRS gas (observed EOA gas delta: ${formatEther(senderPaidGasWei)} PHRS).`,
  };
}

/**
 * Aggregate multiple audited transactions by (blockNumber, payer) to reconcile
 * block-level SponsorRegistry settlement across concurrent or interleaved calls.
 */
export function reconcileBlockSettlements(
  audits: TxFeeAttribution[]
): BlockSettlementReconciliation[] {
  const groups = new Map<string, TxFeeAttribution[]>();
  for (const a of audits) {
    if (!a.isSponsored0x53 || a.feeBearerRole !== "SPONSOR_VAULT" || !a.payer || a.blockNumber === null) continue;
    const key = `${a.blockNumber.toString()}:${a.payer.toLowerCase()}`;
    const list = groups.get(key) ?? [];
    list.push(a);
    groups.set(key, list);
  }

  const results: BlockSettlementReconciliation[] = [];
  for (const items of groups.values()) {
    const first = items[0];
    const totalOwedWei = items.reduce((acc, x) => acc + x.feeOwedWei, 0n);
    const vaultPrevWei = first.vaultLockedBeforeWei ?? 0n;
    const vaultAfterWei = first.vaultLockedAfterWei ?? 0n;
    const observedVaultDebitWei = vaultPrevWei - vaultAfterWei;
    const exactBlockMatch = observedVaultDebitWei === totalOwedWei;

    results.push({
      blockNumber: first.blockNumber!,
      payer: first.payer!,
      txCountInAudit: items.length,
      totalOwedWei,
      vaultPrevWei,
      vaultAfterWei,
      observedVaultDebitWei,
      exactBlockMatch,
      note: exactBlockMatch
        ? `Exact match: ${items.length} audited 0x53 tx(s) account for 100% of block ${first.blockNumber} vault settlement.`
        : `Observed block vault debit (${formatEther(observedVaultDebitWei)} PHRS) differs from audited subset (${formatEther(totalOwedWei)} PHRS); shared sponsor pool had concurrent external activity or top-up in block ${first.blockNumber}.`,
    });
  }

  return results.sort((a, b) => Number(a.blockNumber - b.blockNumber));
}
