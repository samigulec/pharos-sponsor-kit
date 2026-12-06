import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { classifyPoolHealth } from "../src/monitor.js";
import type { VaultState } from "../src/rpc.js";

const REGISTRY: Address = "0x6971878d08a820dcd2ac83a879752788ade4f6c5";
const PAYER: Address = "0x78e4F60a08118F57b63f063bAC296cC38a4adA66";

function makeVault(overrides?: Partial<VaultState>): VaultState {
  return {
    registryAddress: REGISTRY,
    registryPaused: false,
    payer: PAYER,
    lockedBalance: 1000n * 10n ** 18n,
    withdrawPendingAmount: 0n,
    withdrawUnlockTime: 0n,
    blockTag: "latest",
    ...overrides,
  };
}

describe("SponsorRegistry Pool Monitor", () => {
  it("classifies HEALTHY, LOW_HEADROOM, BELOW_WATER_LEVEL, WITHDRAW_PENDING, EMPTY, and REGISTRY_PAUSED", () => {
    const waterLevel = 100n * 10n ** 18n;

    expect(classifyPoolHealth(makeVault({ lockedBalance: 200n * 10n ** 18n }), waterLevel).status).toBe("HEALTHY");
    expect(classifyPoolHealth(makeVault({ lockedBalance: 110n * 10n ** 18n }), waterLevel).status).toBe("LOW_HEADROOM");
    expect(classifyPoolHealth(makeVault({ lockedBalance: 90n * 10n ** 18n }), waterLevel).status).toBe(
      "BELOW_WATER_LEVEL"
    );
    expect(classifyPoolHealth(makeVault({ withdrawPendingAmount: 1n }), waterLevel).status).toBe("WITHDRAW_PENDING");
    expect(classifyPoolHealth(makeVault({ lockedBalance: 0n }), waterLevel).status).toBe("EMPTY");
    expect(classifyPoolHealth(makeVault({ registryPaused: true }), waterLevel).status).toBe("REGISTRY_PAUSED");
  });
});
