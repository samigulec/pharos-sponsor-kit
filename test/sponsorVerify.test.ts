import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { auditSponsorContract, bytecodeHasSelector } from "../src/sponsorVerify.js";
import type { PharosRpcClientLike } from "../src/rpc.js";
import { WILL_PAY_SELECTOR } from "../src/tx0x53.js";

const SPONSOR: Address = "0x78e4F60a08118F57b63f063bAC296cC38a4adA66";
const IMPL: Address = "0x1c3eefb9ee179c385995600a75c0c33ed50ffdc7";
const REGISTRY: Address = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";

function makeMockSponsorRpc(opts: {
  isProxy: boolean;
  erc165Compliant: boolean;
  hasSelector: boolean;
  lockedBalance: bigint;
}): PharosRpcClientLike {
  const implCode = opts.hasSelector ? (`0x6080631e0cf37914` as Hex) : (`0x608063deadbeef14` as Hex);
  return {
    getChainId: async () => 688689n,
    getBlockNumber: async () => 100n,
    getBlock: async () => ({
      number: 100n,
      timestamp: 1_700_000_000n,
      baseFeePerGas: 1_000_000_000n,
      gasLimit: 30_000_000n,
      hash: ("0x" + "aa".repeat(32)) as Hex,
    }),
    getBalance: async () => 0n,
    getTransactionCount: async () => 0n,
    getCode: async (addr) =>
      addr.toLowerCase() === IMPL.toLowerCase() ? implCode : opts.isProxy ? "0x60806040" : implCode,
    getStorageAt: async () =>
      opts.isProxy
        ? (`0x000000000000000000000000${IMPL.slice(2)}` as Hex)
        : (("0x" + "00".repeat(32)) as Hex),
    getGasPrice: async () => 1_000_000_000n,
    getMaxPriorityFeePerGas: async () => 0n,
    call: async () => ({ ok: true, data: "0x" }),
    estimateGas: async () => 30_000n,
    sendRawTransaction: async () => ("0x" + "11".repeat(32)) as Hex,
    getTransactionByHash: async () => null,
    getTransactionReceipt: async () => null,
    waitForReceipt: async () => {
      throw new Error("not implemented");
    },
    getVaultState: async () => ({
      registryAddress: REGISTRY,
      registryPaused: false,
      payer: SPONSOR,
      lockedBalance: opts.lockedBalance,
      withdrawPendingAmount: 0n,
      withdrawUnlockTime: 0n,
      blockTag: "latest",
    }),
    probeErc165Sponsor: async () => ({
      hasCode: true,
      erc165Supported: opts.erc165Compliant,
      invalidIdRejected: opts.erc165Compliant,
      isponsorSupported: opts.erc165Compliant,
      compliant: opts.erc165Compliant,
      details: opts.erc165Compliant ? ["PASS"] : ["FAIL"],
    }),
    simulateWillPay: async () => ({
      call: {
        ok: true,
        data: "0x0000000000000000000000000000000000000000000000000000000000000000",
      },
      canonicalTrue: false,
      canonicalFalse: true,
    }),
    tryReadSponsorQuota: async () => null,
    tryReadSponsorRegistry: async () => REGISTRY,
  };
}

describe("Sponsor Contract Auditor", () => {
  it("resolves EIP-1967 proxy implementation, verifies 0x1e0cf379, ERC-165, and vault readiness", async () => {
    const rpc = makeMockSponsorRpc({
      isProxy: true,
      erc165Compliant: true,
      hasSelector: true,
      lockedBalance: 500n * 10n ** 18n,
    });
    const audit = await auditSponsorContract(rpc, SPONSOR, {
      registryAddress: REGISTRY,
      chainId: 688689n,
    });

    expect(audit.isEip1967Proxy).toBe(true);
    expect(audit.implementationAddress?.toLowerCase()).toBe(IMPL);
    expect(audit.hasWillPaySelector).toBe(true);
    expect(audit.depositReady).toBe(true);
    expect(audit.sponsorshipReady).toBe(true);
    expect(audit.willPayProbe.canonicalBoolReturn).toBe(true);
  });

  it("flags legacy sponsors without ERC-165 as not depositReady while still sponsorshipReady", async () => {
    const rpc = makeMockSponsorRpc({
      isProxy: true,
      erc165Compliant: false,
      hasSelector: true,
      lockedBalance: 100n * 10n ** 18n,
    });
    const audit = await auditSponsorContract(rpc, SPONSOR, {
      registryAddress: REGISTRY,
      chainId: 688689n,
    });

    expect(audit.depositReady).toBe(false);
    expect(audit.sponsorshipReady).toBe(true);
    expect(audit.checks.some((c) => c.code === "ERC165_NON_COMPLIANT")).toBe(true);
  });

  it("detects PUSH4 selector helper accurately", () => {
    expect(bytecodeHasSelector("0x6080631e0cf37914", WILL_PAY_SELECTOR)).toBe(true);
    expect(bytecodeHasSelector("0x608063deadbeef14", WILL_PAY_SELECTOR)).toBe(false);
  });
});
