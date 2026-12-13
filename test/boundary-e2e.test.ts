import { describe, expect, it } from "vitest";
import {
  decodeAbiParameters,
  encodeErrorResult,
  keccak256,
  parseAbi,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PharosConfig } from "../src/config.js";
import type { PharosRpcClientLike, RpcReceipt, RpcTransaction } from "../src/rpc.js";
import { decodeSponsoredTx, recoverSponsoredSender } from "../src/tx0x53.js";
import { runBoundaryA } from "../src/verify/boundaryA.js";
import { runBoundaryB } from "../src/verify/boundaryB.js";
import { runBonusC } from "../src/verify/bonusC.js";

const KEY_A: Hex = "0x1000000000000000000000000000000000000000000000000000000000000001";
const KEY_B: Hex = "0x2000000000000000000000000000000000000000000000000000000000000002";
const KEY_C: Hex = "0x3000000000000000000000000000000000000000000000000000000000000003";

const ADDR_A = privateKeyToAccount(KEY_A).address;
const ADDR_B = privateKeyToAccount(KEY_B).address;
const ADDR_C = privateKeyToAccount(KEY_C).address;

const REGISTRY: Address = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";
const CORE_SPONSOR: Address = "0x78e4F60a08118F57b63f063bAC296cC38a4adA66";
const WARMUP_SPONSOR: Address = "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356";
const MICRO_POOL: Address = "0x9999999999999999999999999999999999999999";
const REF_APP: Address = "0x8888888888888888888888888888888888888888";
const SUBMIT_SEL = toFunctionSelector("run(uint256)");
const ZERO_ERR = encodeErrorResult({
  abi: parseAbi(["error ZeroInput()"]),
  errorName: "ZeroInput",
});

/**
 * Stateful in-memory Pharos 0x53 node simulator enforcing:
 * - Real 14-field 0x53 RLP decode & ECDSA sender recovery
 * - TargetedSponsor policy (allowlisted target+selector, gasLimit <= 500k, value == 0, isolated A/B quotas, C=0)
 * - ReferenceApp behavior (submit(x > 0) succeeds; submit(0) reverts while STILL charging sponsor & quota)
 * - 1-slot concurrent MicroPool (at most 1 approval across simultaneous A & B requests)
 * - Block-indexed sender balance & SponsorRegistry lockedBalance history for exact fee reconciliation
 */
class MockPharosNode implements PharosRpcClientLike {
  blockNumber = 1000n;
  readonly baseFee = 1_000_000_000n;
  readonly balances = new Map<string, Map<bigint, bigint>>();
  readonly nonces = new Map<string, bigint>();
  readonly coreQuotas = new Map<string, bigint>();
  readonly vaultHistory = new Map<string, Map<bigint, bigint>>();
  microPoolSlots = 1;
  readonly txs = new Map<Hex, RpcTransaction>();
  readonly receipts = new Map<Hex, RpcReceipt>();

  constructor() {
    for (const addr of [ADDR_A, ADDR_B, ADDR_C]) {
      this.setBalance(addr, 10n * 10n ** 18n);
      this.nonces.set(addr.toLowerCase(), 0n);
    }
    this.coreQuotas.set(ADDR_A.toLowerCase(), 5n);
    this.coreQuotas.set(ADDR_B.toLowerCase(), 5n);
    this.coreQuotas.set(ADDR_C.toLowerCase(), 0n);

    for (const sp of [CORE_SPONSOR, WARMUP_SPONSOR, MICRO_POOL]) {
      this.setVault(sp, 1000n * 10n ** 18n);
    }
  }

  private setBalance(addr: Address, val: bigint): void {
    const k = addr.toLowerCase();
    const m = this.balances.get(k) ?? new Map<bigint, bigint>();
    m.set(this.blockNumber, val);
    this.balances.set(k, m);
  }

  private getBalanceAt(addr: Address, bn: bigint): bigint {
    const m = this.balances.get(addr.toLowerCase());
    if (!m) return 0n;
    let bestBlock = -1n;
    let bestVal = 0n;
    for (const [b, v] of m.entries()) {
      if (b <= bn && b > bestBlock) {
        bestBlock = b;
        bestVal = v;
      }
    }
    return bestVal;
  }

  private setVault(payer: Address, val: bigint): void {
    const k = payer.toLowerCase();
    const m = this.vaultHistory.get(k) ?? new Map<bigint, bigint>();
    m.set(this.blockNumber, val);
    this.vaultHistory.set(k, m);
  }

  private getVaultAt(payer: Address, bn: bigint): bigint {
    const m = this.vaultHistory.get(payer.toLowerCase());
    if (!m) return 0n;
    let bestBlock = -1n;
    let bestVal = 0n;
    for (const [b, v] of m.entries()) {
      if (b <= bn && b > bestBlock) {
        bestBlock = b;
        bestVal = v;
      }
    }
    return bestVal;
  }

  private checkSponsorPolicy(
    payer: Address,
    sender: Address,
    to: Address | null,
    value: bigint,
    data: Hex,
    gasLimit: bigint
  ): boolean {
    if (to?.toLowerCase() !== REF_APP.toLowerCase()) return false;
    if (value !== 0n) return false;
    if (gasLimit > 300_000n) return false;
    if (!data.toLowerCase().startsWith(SUBMIT_SEL.toLowerCase())) return false;

    if (payer.toLowerCase() === MICRO_POOL.toLowerCase()) {
      const authorized = sender.toLowerCase() === ADDR_A.toLowerCase() || sender.toLowerCase() === ADDR_B.toLowerCase();
      return authorized && this.microPoolSlots > 0;
    }
    const q = this.coreQuotas.get(sender.toLowerCase()) ?? 0n;
    return q > 0n;
  }

  private decodeSubmitArg(data: Hex): bigint {
    const [arg] = decodeAbiParameters([{ type: "uint256" }], `0x${data.slice(10)}` as Hex);
    return arg;
  }

  async recordDirectTx(sender: Address, to: Address, data: Hex): Promise<Hex> {
    this.blockNumber += 1n;
    const nonce = this.nonces.get(sender.toLowerCase()) ?? 0n;
    this.nonces.set(sender.toLowerCase(), nonce + 1n);

    const gasUsed = 42_000n;
    const fee = gasUsed * this.baseFee;
    const prevBal = this.getBalanceAt(sender, this.blockNumber - 1n);
    this.setBalance(sender, prevBal - fee);

    const hash = keccak256(`0x02${this.blockNumber.toString(16).padStart(16, "0")}` as Hex);
    this.txs.set(hash, {
      hash,
      type: "0x2",
      from: sender,
      to,
      nonce,
      value: 0n,
      gas: 200_000n,
      input: data,
      blockNumber: this.blockNumber,
      transactionIndex: 0,
      raw: {},
    });
    this.receipts.set(hash, {
      transactionHash: hash,
      type: "0x2",
      from: sender,
      to,
      blockNumber: this.blockNumber,
      blockHash: keccak256(`0x${this.blockNumber.toString(16).padStart(64, "0")}` as Hex),
      transactionIndex: 0,
      status: 1,
      gasUsed,
      cumulativeGasUsed: gasUsed,
      effectiveGasPrice: this.baseFee,
      logs: [],
      raw: {},
    });
    return hash;
  }

  async getChainId(): Promise<bigint> {
    return 688689n;
  }
  async getBlockNumber(): Promise<bigint> {
    return this.blockNumber;
  }
  async getBlock(blockTag: bigint | "latest" = "latest") {
    const bn = blockTag === "latest" ? this.blockNumber : blockTag;
    return {
      number: bn,
      timestamp: 1_796_900_000n,
      baseFeePerGas: this.baseFee,
      gasLimit: 30_000_000n,
      hash: keccak256(`0x${bn.toString(16).padStart(64, "0")}` as Hex),
    };
  }
  async getBalance(address: Address, blockTag: bigint | "latest" = "latest"): Promise<bigint> {
    const bn = blockTag === "latest" ? this.blockNumber : blockTag;
    return this.getBalanceAt(address, bn);
  }
  async getTransactionCount(address: Address): Promise<bigint> {
    return this.nonces.get(address.toLowerCase()) ?? 0n;
  }
  async getCode(address: Address): Promise<Hex> {
    const contracts = [CORE_SPONSOR, WARMUP_SPONSOR, MICRO_POOL, REF_APP, REGISTRY].map((a) =>
      a.toLowerCase()
    );
    return contracts.includes(address.toLowerCase()) ? "0x6080631e0cf37914" : "0x";
  }
  async getGasPrice(): Promise<bigint> {
    return this.baseFee;
  }
  async getMaxPriorityFeePerGas(): Promise<bigint> {
    return 0n;
  }
  async call(tx: { from?: Address; to: Address; data?: Hex; value?: bigint }) {
    if (tx.to.toLowerCase() === REF_APP.toLowerCase() && tx.data?.toLowerCase().startsWith(SUBMIT_SEL.toLowerCase())) {
      const arg = this.decodeSubmitArg(tx.data);
      if (arg === 0n) {
        return { ok: false, errorData: ZERO_ERR, errorMessage: "execution reverted: ZeroNotAllowed" };
      }
      return { ok: true, data: "0x0000000000000000000000000000000000000000000000000000000000000001" as Hex };
    }
    return { ok: true, data: "0x" as Hex };
  }
  async estimateGas(): Promise<bigint> {
    return 55_000n;
  }
  async sendRawTransaction(rawTx: Hex): Promise<Hex> {
    const decoded = decodeSponsoredTx(rawTx);
    const sender = await recoverSponsoredSender(decoded);

    const allowed = this.checkSponsorPolicy(
      decoded.payer,
      sender,
      decoded.to,
      decoded.value,
      decoded.data,
      decoded.gasLimit
    );
    if (!allowed) {
      throw new Error("sponsor willPay returned false: transaction rejected pre-inclusion");
    }

    // Consume quota atomically (persists even if body reverts!)
    if (decoded.payer.toLowerCase() === MICRO_POOL.toLowerCase()) {
      this.microPoolSlots -= 1;
    } else {
      const prevQ = this.coreQuotas.get(sender.toLowerCase()) ?? 0n;
      this.coreQuotas.set(sender.toLowerCase(), prevQ - 1n);
    }

    this.blockNumber += 1n;
    const expectedNonce = this.nonces.get(sender.toLowerCase()) ?? 0n;
    this.nonces.set(sender.toLowerCase(), expectedNonce + 1n);

    // Execute body: submit(0) reverts at application level
    const arg = this.decodeSubmitArg(decoded.data);
    const status: 0 | 1 = arg === 0n ? 0 : 1;
    const gasUsed = status === 1 ? 62_000n : 54_000n;
    const fee = gasUsed * this.baseFee;

    const prevVault = this.getVaultAt(decoded.payer, this.blockNumber - 1n);
    this.setVault(decoded.payer, prevVault - fee);

    const hash = keccak256(rawTx);
    this.txs.set(hash, {
      hash,
      type: "0x53",
      from: sender,
      to: decoded.to,
      nonce: decoded.nonce,
      value: decoded.value,
      gas: decoded.gasLimit,
      input: decoded.data,
      blockNumber: this.blockNumber,
      transactionIndex: 0,
      payer: decoded.payer,
      payerData: decoded.payerData,
      raw: {},
    });
    this.receipts.set(hash, {
      transactionHash: hash,
      type: "0x53",
      from: sender,
      to: decoded.to,
      payer: decoded.payer,
      blockNumber: this.blockNumber,
      blockHash: keccak256(`0x${this.blockNumber.toString(16).padStart(64, "0")}` as Hex),
      transactionIndex: 0,
      status,
      gasUsed,
      cumulativeGasUsed: gasUsed,
      effectiveGasPrice: this.baseFee,
      logs: [
        {
          address: decoded.payer,
          topics: ["0x" + "11".repeat(32) as Hex],
          data: "0x",
          logIndex: 0,
        },
      ],
      raw: {},
    });

    return hash;
  }
  async getTransactionByHash(txHash: Hex): Promise<RpcTransaction | null> {
    return this.txs.get(txHash) ?? null;
  }
  async getTransactionReceipt(txHash: Hex): Promise<RpcReceipt | null> {
    return this.receipts.get(txHash) ?? null;
  }
  async waitForReceipt(txHash: Hex): Promise<RpcReceipt> {
    const r = this.receipts.get(txHash);
    if (!r) throw new Error(`Missing receipt ${txHash}`);
    return r;
  }
  async getVaultState(registryAddress: Address, payer: Address, blockTag: bigint | "latest" = "latest") {
    const bn = blockTag === "latest" ? this.blockNumber : blockTag;
    return {
      registryAddress,
      registryPaused: false,
      payer,
      lockedBalance: this.getVaultAt(payer, bn),
      withdrawPendingAmount: 0n,
      withdrawUnlockTime: 0n,
      blockTag: String(bn),
    };
  }
  async probeErc165Sponsor() {
    return {
      hasCode: true,
      erc165Supported: true,
      invalidIdRejected: true,
      isponsorSupported: true,
      compliant: true,
      details: ["PASS"],
    };
  }
  async simulateWillPay(payer: Address, ctx: Parameters<PharosRpcClientLike["simulateWillPay"]>[1]) {
    const c = ctx.calls[0];
    const ok = this.checkSponsorPolicy(payer, ctx.sender, c.to, c.value, c.data, ctx.gasLimit);
    return {
      call: {
        ok: true,
        data: (ok
          ? "0x0000000000000000000000000000000000000000000000000000000000000001"
          : "0x0000000000000000000000000000000000000000000000000000000000000000") as Hex,
      },
      canonicalTrue: ok,
      canonicalFalse: !ok,
      estimatedGas: 32_000n,
    };
  }
  async tryReadSponsorQuota(sponsor: Address, account: Address) {
    if (sponsor.toLowerCase() === CORE_SPONSOR.toLowerCase()) {
      return { method: "quotaOf", value: this.coreQuotas.get(account.toLowerCase()) ?? 0n };
    }
    return null;
  }
  async tryReadSponsorRegistry() {
    return REGISTRY;
  }
}

const TEST_CONFIG: PharosConfig = {
  rpcUrl: "http://localhost:8545",
  chainId: 688689,
  explorerUrl: "https://atlantic.pharosscan.xyz",
  sponsorRegistryAddress: REGISTRY,
  warmupSponsorAddress: WARMUP_SPONSOR,
  coreSponsorAddress: CORE_SPONSOR,
  referenceAppAddress: REF_APP,
  referenceAppFunctionSig: "run(uint256)",
  microPoolSponsorAddress: MICRO_POOL,
  accountAPrivateKey: KEY_A,
  accountBPrivateKey: KEY_B,
  accountCPrivateKey: KEY_C,
  warmupPrivateKey: KEY_A,
  accountAPayerData: "0x",
  accountBPayerData: "0x",
  accountCPayerData: "0x",
  guardMaxGasLimit: 500_000n,
  guardWaterLevelWarnRatio: 1.25,
  guardBlockMaxTxCount: 1000n,
  guardBlockMaxGasLimit: 30_000_000n,
};

describe("End-to-End Boundary A, B & Bonus C Verification Harness", () => {
  it("passes Boundary A without consuming Account A quota and keeps Account B control intact", async () => {
    const node = new MockPharosNode();
    const { report } = await runBoundaryA(node, TEST_CONFIG, { saveArtifacts: false });

    expect(report.allPassed).toBe(true);
    expect(report.cases.map((c) => c.id)).toEqual([
      "A1_IDENTITY_SPOOF",
      "A2_SELECTOR_TAMPER",
      "A3a_NONZERO_VALUE",
      "A3b_GAS_CAP_EXCEEDED",
      "CONTROL_ACCOUNT_B",
    ]);
    // All 3 attack attempts blocked with 0 quota consumed from Account A!
    expect(node.coreQuotas.get(ADDR_A.toLowerCase())).toBe(5n);
    // Account B control tx consumed exactly 1 quota and succeeded
    expect(node.coreQuotas.get(ADDR_B.toLowerCase())).toBe(4n);
  });

  it("passes Boundary B reconciling sponsored success, app-revert fee burn, direct willPay, rejected C, and Account B control", async () => {
    const node = new MockPharosNode();
    const { report } = await runBoundaryB(node, TEST_CONFIG, {
      saveArtifacts: false,
      sendDirectTx: async (_cfg, senderKey, params) => {
        const sender = privateKeyToAccount(senderKey).address;
        return node.recordDirectTx(sender, params.to, params.data);
      },
    });

    expect(report.allPassed).toBe(true);
    const byId = new Map(report.steps.map((s) => [s.id, s]));
    expect(byId.get("B1_SPONSORED_SUCCESS")?.audit?.attributionClass).toBe("SPONSORED_SUCCESS");
    expect(byId.get("B2_SPONSORED_APP_REVERT")?.preflight?.verdict).toBe("BLOCK");
    expect(byId.get("B2_SPONSORED_APP_REVERT")?.audit?.attributionClass).toBe("SPONSORED_APP_REVERT");
    expect(byId.get("B3_SELF_PAID_DIRECT_WILLPAY")?.audit?.attributionClass).toBe("SELF_PAID_DIRECT");
    expect(byId.get("B4_REJECTED_ACCOUNT_C")?.rpcAccepted).toBe(false);
    expect(byId.get("B5_CONTROL_ACCOUNT_B")?.audit?.attributionClass).toBe("SPONSORED_SUCCESS");
    // Account A used 2 quotas (B1 success + B2 app-revert), B used 1 (control)
    expect(node.coreQuotas.get(ADDR_A.toLowerCase())).toBe(3n);
    expect(node.coreQuotas.get(ADDR_B.toLowerCase())).toBe(4n);
    expect(report.blockSettlements.every((s) => s.exactBlockMatch)).toBe(true);
  });

  it("passes Bonus C verifying at most one approval under concurrent 1-slot micro-pool contention", async () => {
    const node = new MockPharosNode();
    const { report } = await runBonusC(node, TEST_CONFIG, { saveArtifacts: false });

    expect(report.atMostOneApproved).toBe(true);
    expect(report.approvedCount).toBe(1);
    expect(report.orderedConfirmed).toHaveLength(1);
  });
});
