import { describe, expect, it } from "vitest";
import { encodeErrorResult, parseAbi, type Address, type Hex } from "viem";
import { computeWaterLevel, decodeRevertReason, runPreflightGuard } from "../src/preflight.js";
import type { CallResult, PharosRpcClientLike, VaultState } from "../src/rpc.js";
import type { SponsoredTxUnsigned } from "../src/tx0x53.js";

const SENDER: Address = "0x1111111111111111111111111111111111111111";
const PAYER: Address = "0x78e4F60a08118F57b63f063bAC296cC38a4adA66";
const TARGET: Address = "0x2222222222222222222222222222222222222222";
const REGISTRY: Address = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";

function makeMockRpc(overrides?: {
  baseFee?: bigint;
  senderBalance?: bigint;
  senderNonce?: bigint;
  vault?: Partial<VaultState>;
  willPayResult?: { call: CallResult; canonicalTrue: boolean; canonicalFalse: boolean; estimatedGas?: bigint };
  bodyCall?: CallResult;
  bodyGas?: bigint;
}): PharosRpcClientLike {
  const vault: VaultState = {
    registryAddress: REGISTRY,
    registryPaused: false,
    payer: PAYER,
    lockedBalance: 1_000_000_000_000_000_000_000n, // 1000 PHRS
    withdrawPendingAmount: 0n,
    withdrawUnlockTime: 0n,
    blockTag: "latest",
    ...overrides?.vault,
  };

  return {
    getChainId: async () => 688689n,
    getBlockNumber: async () => 100n,
    getBlock: async () => ({
      number: 100n,
      timestamp: 1_700_000_000n,
      baseFeePerGas: overrides?.baseFee ?? 1_000_000_000n,
      gasLimit: 30_000_000n,
      hash: "0x" + "aa".repeat(32) as Hex,
    }),
    getBalance: async () => overrides?.senderBalance ?? 1_000_000_000_000_000_000n,
    getTransactionCount: async () => overrides?.senderNonce ?? 0n,
    getCode: async (addr) => (addr.toLowerCase() === PAYER.toLowerCase() ? "0x60806040" : "0x"),
    getGasPrice: async () => 1_000_000_000n,
    getMaxPriorityFeePerGas: async () => 1_000_000_000n,
    call: async () => overrides?.bodyCall ?? { ok: true, data: "0x01" },
    estimateGas: async () => overrides?.bodyGas ?? 45_000n,
    sendRawTransaction: async () => "0x" + "11".repeat(32) as Hex,
    getTransactionByHash: async () => null,
    getTransactionReceipt: async () => null,
    waitForReceipt: async () => {
      throw new Error("not implemented");
    },
    getVaultState: async () => vault,
    probeErc165Sponsor: async () => ({
      hasCode: true,
      erc165Supported: true,
      invalidIdRejected: true,
      isponsorSupported: true,
      compliant: true,
      details: [],
    }),
    simulateWillPay: async () =>
      overrides?.willPayResult ?? {
        call: {
          ok: true,
          data: "0x0000000000000000000000000000000000000000000000000000000000000001",
        },
        canonicalTrue: true,
        canonicalFalse: false,
        estimatedGas: 35_000n,
      },
    tryReadSponsorQuota: async () => null,
    tryReadSponsorRegistry: async () => REGISTRY,
  };
}

const baseTx: SponsoredTxUnsigned = {
  chainId: 688689n,
  nonce: 0n,
  maxPriorityFeePerGas: 1_000_000_000n,
  maxFeePerGas: 3_000_000_000n,
  gasLimit: 200_000n,
  to: TARGET,
  value: 0n,
  data: "0xdeadbeef",
  accessList: [],
  payer: PAYER,
  payerData: "0x",
};

describe("Preflight Guard", () => {
  it("returns PASS for a clean, well-sized contract-sponsored 0x53 transaction", async () => {
    const report = await runPreflightGuard(makeMockRpc(), baseTx, SENDER, {
      registryAddress: REGISTRY,
      maxPolicyGasLimit: 500_000n,
    });
    expect(report.verdict).toBe("PASS");
    expect(report.payerKind).toBe("CONTRACT");
    expect(report.checks.some((c) => c.code === "WILL_PAY_APPROVED")).toBe(true);
    expect(report.checks.some((c) => c.code === "BODY_SIMULATION_OK")).toBe(true);
    expect(report.recommendedGasLimit).toBeGreaterThan(80_000n);
  });

  it("blocks revert-prone calls BEFORE broadcast so sponsor quota is not wasted", async () => {
    const revertData = encodeErrorResult({
      abi: parseAbi(["error ZeroNotAllowed()"]),
      errorName: "ZeroNotAllowed",
    });
    const rpc = makeMockRpc({
      bodyCall: { ok: false, errorData: revertData, errorMessage: "execution reverted" },
    });

    const report = await runPreflightGuard(rpc, baseTx, SENDER, { registryAddress: REGISTRY });
    expect(report.verdict).toBe("BLOCK");
    const check = report.checks.find((c) => c.code === "BODY_REVERT_RISK");
    expect(check).toBeDefined();
    expect(check?.message).toContain("ZeroNotAllowed()");
    expect(report.protocolNote).toContain("application revert still consumes sponsor quota");
  });

  it("blocks when willPay returns false or malformed data", async () => {
    const rpcFalse = makeMockRpc({
      willPayResult: {
        call: {
          ok: true,
          data: "0x0000000000000000000000000000000000000000000000000000000000000000",
        },
        canonicalTrue: false,
        canonicalFalse: true,
      },
    });
    const r1 = await runPreflightGuard(rpcFalse, baseTx, SENDER, { registryAddress: REGISTRY });
    expect(r1.verdict).toBe("BLOCK");
    expect(r1.checks.some((c) => c.code === "WILL_PAY_REJECTED")).toBe(true);

    const rpcMalformed = makeMockRpc({
      willPayResult: {
        call: { ok: true, data: "0x01" },
        canonicalTrue: false,
        canonicalFalse: false,
      },
    });
    const r2 = await runPreflightGuard(rpcMalformed, baseTx, SENDER, { registryAddress: REGISTRY });
    expect(r2.verdict).toBe("BLOCK");
    expect(r2.checks.some((c) => c.code === "WILL_PAY_MALFORMED_RETURN")).toBe(true);
  });

  it("blocks pending vault withdrawal, undersized gas, and insufficient sender value balance", async () => {
    const rpcWithdraw = makeMockRpc({
      vault: { withdrawPendingAmount: 1n },
      senderBalance: 0n,
    });
    const report = await runPreflightGuard(
      rpcWithdraw,
      { ...baseTx, value: 10n, gasLimit: 50_000n },
      SENDER,
      { registryAddress: REGISTRY }
    );
    expect(report.verdict).toBe("BLOCK");
    expect(report.checks.some((c) => c.code === "VAULT_WITHDRAWAL_PENDING")).toBe(true);
    expect(report.checks.some((c) => c.code === "SENDER_INSUFFICIENT_VALUE_BALANCE")).toBe(true);
    expect(report.checks.some((c) => c.code === "SENDER_NOT_ACTIVATED")).toBe(true);
    expect(report.checks.some((c) => c.code === "GAS_LIMIT_UNDERSIZED")).toBe(true);
  });

  it("blocks gasLimit exceeding the 20M Atlantic protocol cap", async () => {
    const report = await runPreflightGuard(makeMockRpc(), { ...baseTx, gasLimit: 25_000_000n }, SENDER, {
      registryAddress: REGISTRY,
    });
    expect(report.verdict).toBe("BLOCK");
    expect(report.checks.some((c) => c.code === "GAS_LIMIT_EXCEEDS_PROTOCOL_CAP")).toBe(true);
  });

  it("warns on inflated gas limits and computes overflow-safe water levels", async () => {
    const report = await runPreflightGuard(makeMockRpc(), { ...baseTx, gasLimit: 1_000_000n }, SENDER, {
      registryAddress: REGISTRY,
      maxPolicyGasLimit: 500_000n,
    });
    expect(report.verdict).toBe("WARN");
    expect(report.checks.some((c) => c.code === "GAS_LIMIT_INFLATED")).toBe(true);

    expect(computeWaterLevel(1000n, 30_000_000n, 1_000_000_000n)).toBe(30_000_000_000_000_000_000n);
    expect(decodeRevertReason(undefined, "reverted")).toBe("reverted");
  });
});
