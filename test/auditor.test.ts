import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import {
  auditTransactionFee,
  computeBlockSettlement,
  reconcileBlockSettlements,
} from "../src/auditor.js";
import type { PharosRpcClientLike, RpcReceipt, RpcTransaction } from "../src/rpc.js";

const SENDER: Address = "0x1111111111111111111111111111111111111111";
const PAYER: Address = "0x78e4F60a08118F57b63f063bAC296cC38a4adA66";
const TARGET: Address = "0x2222222222222222222222222222222222222222";
const REGISTRY: Address = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";
const TX_HASH: Hex = "0x" + "ab".repeat(32) as Hex;

function makeAuditRpc(params: {
  tx: RpcTransaction;
  receipt: RpcReceipt;
  senderBalanceBefore: bigint;
  senderBalanceAfter: bigint;
  vaultBefore: bigint;
  vaultAfter: bigint;
}): PharosRpcClientLike {
  return {
    getChainId: async () => 688689n,
    getBlockNumber: async () => params.receipt.blockNumber,
    getBlock: async () => ({
      number: params.receipt.blockNumber,
      timestamp: 1_700_000_000n,
      baseFeePerGas: 1_000_000_000n,
      gasLimit: 30_000_000n,
      hash: "0x" + "cc".repeat(32) as Hex,
    }),
    getBalance: async (_addr, tag) =>
      tag === params.receipt.blockNumber - 1n
        ? params.senderBalanceBefore
        : params.senderBalanceAfter,
    getTransactionCount: async () => 1n,
    getCode: async () => "0x",
    getGasPrice: async () => 1_000_000_000n,
    getMaxPriorityFeePerGas: async () => 1_000_000_000n,
    call: async () => ({ ok: true, data: "0x" }),
    estimateGas: async () => 21_000n,
    sendRawTransaction: async () => TX_HASH,
    getTransactionByHash: async () => params.tx,
    getTransactionReceipt: async () => params.receipt,
    waitForReceipt: async () => params.receipt,
    getVaultState: async (_reg, _payer, tag) => ({
      registryAddress: REGISTRY,
      registryPaused: false,
      payer: PAYER,
      lockedBalance:
        tag === params.receipt.blockNumber - 1n ? params.vaultBefore : params.vaultAfter,
      withdrawPendingAmount: 0n,
      withdrawUnlockTime: 0n,
      blockTag: String(tag),
    }),
    probeErc165Sponsor: async () => ({
      hasCode: true,
      erc165Supported: true,
      invalidIdRejected: true,
      isponsorSupported: true,
      compliant: true,
      details: [],
    }),
    simulateWillPay: async () => ({
      call: { ok: true, data: "0x01" },
      canonicalTrue: true,
      canonicalFalse: false,
    }),
    tryReadSponsorQuota: async () => null,
    tryReadSponsorRegistry: async () => REGISTRY,
  };
}

describe("Receipt Parser & Fee-Attribution Auditor", () => {
  it("reconciles SPONSORED_SUCCESS (0x53, status=1): payer vault debited, sender pays 0 gas", async () => {
    const gasUsed = 65_000n;
    const effPrice = 2_000_000_000n;
    const fee = gasUsed * effPrice;

    const rpc = makeAuditRpc({
      tx: {
        hash: TX_HASH,
        type: "0x53",
        from: SENDER,
        to: TARGET,
        nonce: 0n,
        value: 0n,
        gas: 200_000n,
        input: "0x12345678",
        blockNumber: 500n,
        transactionIndex: 0,
        payer: PAYER,
        raw: {},
      },
      receipt: {
        transactionHash: TX_HASH,
        type: "0x53",
        from: SENDER,
        to: TARGET,
        blockNumber: 500n,
        blockHash: "0x" + "dd".repeat(32) as Hex,
        transactionIndex: 0,
        status: 1,
        gasUsed,
        cumulativeGasUsed: gasUsed,
        effectiveGasPrice: effPrice,
        logs: [],
        raw: {},
      },
      senderBalanceBefore: 10n ** 18n,
      senderBalanceAfter: 10n ** 18n,
      vaultBefore: 1000n * 10n ** 18n,
      vaultAfter: 1000n * 10n ** 18n - fee,
    });

    const audit = await auditTransactionFee(rpc, TX_HASH, { registryAddress: REGISTRY });
    expect(audit.attributionClass).toBe("SPONSORED_SUCCESS");
    expect(audit.feeBearerRole).toBe("SPONSOR_VAULT");
    expect(audit.feeBearer).toBe(PAYER);
    expect(audit.senderPaidGasWei).toBe(0n);
    expect(audit.vaultBlockDebitWei).toBe(fee);
    expect(audit.reconciled).toBe(true);

    const settlements = reconcileBlockSettlements([audit]);
    expect(settlements).toHaveLength(1);
    expect(settlements[0].exactBlockMatch).toBe(true);
  });

  it("reconciles SPONSORED_APP_REVERT (0x53, status=0): payer vault STILL pays gas while value rolls back", async () => {
    const gasUsed = 58_000n;
    const effPrice = 2_000_000_000n;
    const fee = gasUsed * effPrice;

    const rpc = makeAuditRpc({
      tx: {
        hash: TX_HASH,
        type: "0x53",
        from: SENDER,
        to: TARGET,
        nonce: 1n,
        value: 5_000n,
        gas: 200_000n,
        input: "0x12345678",
        blockNumber: 501n,
        transactionIndex: 2,
        payer: PAYER,
        raw: {},
      },
      receipt: {
        transactionHash: TX_HASH,
        type: "0x53",
        from: SENDER,
        to: TARGET,
        blockNumber: 501n,
        blockHash: "0x" + "ee".repeat(32) as Hex,
        transactionIndex: 2,
        status: 0,
        gasUsed,
        cumulativeGasUsed: gasUsed,
        effectiveGasPrice: effPrice,
        logs: [],
        raw: {},
      },
      senderBalanceBefore: 10n ** 18n,
      senderBalanceAfter: 10n ** 18n, // value rolled back & sender paid 0 gas
      vaultBefore: 1000n * 10n ** 18n,
      vaultAfter: 1000n * 10n ** 18n - fee,
    });

    const audit = await auditTransactionFee(rpc, TX_HASH, { registryAddress: REGISTRY });
    expect(audit.attributionClass).toBe("SPONSORED_APP_REVERT");
    expect(audit.feeBearerRole).toBe("SPONSOR_VAULT");
    expect(audit.senderPaidGasWei).toBe(0n);
    expect(audit.vaultBlockDebitWei).toBe(fee);
    expect(audit.reconciled).toBe(true);
  });

  it("distinguishes SPONSOR_DECLINED_ON_CHAIN (status=0, 0 auth logs, sender paid gas) from SPONSORED_APP_REVERT", async () => {
    const gasUsed = 38_000n;
    const effPrice = 1_000_000_000n;
    const fee = gasUsed * effPrice;

    const rpc = makeAuditRpc({
      tx: {
        hash: TX_HASH,
        type: "0x53",
        from: SENDER,
        to: TARGET,
        nonce: 1n,
        value: 0n,
        gas: 150_000n,
        input: "0xa444f5e9",
        blockNumber: 505n,
        transactionIndex: 0,
        payer: PAYER,
        raw: {},
      },
      receipt: {
        transactionHash: TX_HASH,
        type: "0x53",
        from: SENDER,
        to: TARGET,
        payer: PAYER,
        blockNumber: 505n,
        blockHash: ("0x" + "ee".repeat(32)) as Hex,
        transactionIndex: 0,
        status: 0,
        gasUsed,
        cumulativeGasUsed: gasUsed,
        effectiveGasPrice: effPrice,
        logs: [], // NO QuotaReserved log emitted
        raw: {},
      },
      senderBalanceBefore: 10n ** 18n,
      senderBalanceAfter: 10n ** 18n - fee, // sender paid gas on sponsor decline
      vaultBefore: 410n * 10n ** 18n,
      vaultAfter: 410n * 10n ** 18n,
    });

    const audit = await auditTransactionFee(rpc, TX_HASH, { registryAddress: REGISTRY });
    expect(audit.attributionClass).toBe("SPONSOR_DECLINED_ON_CHAIN");
    expect(audit.feeBearerRole).toBe("SENDER_EOA");
    expect(audit.senderPaidGasWei).toBe(fee);
    expect(audit.payerLogCount).toBe(0);
    expect(audit.reconciled).toBe(true);
  });

  it("reconciles SELF_PAID_DIRECT (0x02): sender EOA directly pays gas", async () => {
    const gasUsed = 42_000n;
    const effPrice = 2_000_000_000n;
    const fee = gasUsed * effPrice;

    const rpc = makeAuditRpc({
      tx: {
        hash: TX_HASH,
        type: "0x2",
        from: SENDER,
        to: PAYER,
        nonce: 2n,
        value: 0n,
        gas: 100_000n,
        input: "0x1e0cf379",
        blockNumber: 502n,
        transactionIndex: 0,
        raw: {},
      },
      receipt: {
        transactionHash: TX_HASH,
        type: "0x2",
        from: SENDER,
        to: PAYER,
        blockNumber: 502n,
        blockHash: "0x" + "ff".repeat(32) as Hex,
        transactionIndex: 0,
        status: 1,
        gasUsed,
        cumulativeGasUsed: gasUsed,
        effectiveGasPrice: effPrice,
        logs: [],
        raw: {},
      },
      senderBalanceBefore: 10n ** 18n,
      senderBalanceAfter: 10n ** 18n - fee,
      vaultBefore: 1000n * 10n ** 18n,
      vaultAfter: 1000n * 10n ** 18n,
    });

    const audit = await auditTransactionFee(rpc, TX_HASH, { registryAddress: REGISTRY });
    expect(audit.attributionClass).toBe("SELF_PAID_DIRECT");
    expect(audit.feeBearerRole).toBe("SENDER_EOA");
    expect(audit.senderPaidGasWei).toBe(fee);
    expect(audit.reconciled).toBe(true);
  });

  it("matches the exact block-level settlement vectors from Pharos EIP §Test Cases #5", () => {
    // (L_prev, L_final, owed) = (1000, 0, 300) => charged=0, final=0
    const v1 = computeBlockSettlement(1000n, 0n, 300n);
    expect(v1).toEqual({ charged: 0n, lAfterSettlement: 0n, shortfall: 300n });

    // (L_prev, L_final, owed) = (500, 500, 500) => charged=500, final=0
    const v2 = computeBlockSettlement(500n, 500n, 500n);
    expect(v2).toEqual({ charged: 500n, lAfterSettlement: 0n, shortfall: 0n });
  });
});
