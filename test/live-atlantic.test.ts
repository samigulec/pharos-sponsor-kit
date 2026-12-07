import { describe, expect, it } from "vitest";
import { ATLANTIC_DEFAULTS, loadConfig } from "../src/config.js";
import { PharosRpcClient } from "../src/rpc.js";
import { auditTransactionFee } from "../src/auditor.js";
import { auditSponsorContract } from "../src/sponsorVerify.js";

const runLive = process.env.LIVE_ATLANTIC === "1";

describe.skipIf(!runLive)("Live Pharos Atlantic Testnet Read-Only Integration", () => {
  const config = loadConfig();
  const rpc = new PharosRpcClient(config.rpcUrl);

  it("verifies Atlantic chainId and live SponsorRegistry + Core/Warmup sponsors", async () => {
    const chainId = await rpc.getChainId();
    expect(chainId).toBe(BigInt(ATLANTIC_DEFAULTS.chainId));

    const [warmupAudit, coreAudit] = await Promise.all([
      auditSponsorContract(rpc, ATLANTIC_DEFAULTS.warmupSponsorAddress, {
        registryAddress: ATLANTIC_DEFAULTS.sponsorRegistryAddress,
        chainId,
      }),
      auditSponsorContract(rpc, ATLANTIC_DEFAULTS.coreSponsorAddress, {
        registryAddress: ATLANTIC_DEFAULTS.sponsorRegistryAddress,
        chainId,
      }),
    ]);

    expect(warmupAudit.isEip1967Proxy).toBe(true);
    expect(warmupAudit.hasWillPaySelector).toBe(true);
    expect(warmupAudit.sponsorshipReady).toBe(true);

    expect(coreAudit.isEip1967Proxy).toBe(true);
    expect(coreAudit.hasWillPaySelector).toBe(true);
    expect(coreAudit.sponsorshipReady).toBe(true);
  }, 20_000);

  it("reconciles a real confirmed Atlantic 0x53 sponsored tx to the exact wei", async () => {
    // Confirmed live FaucetSponsor 0x53 transaction on Atlantic Testnet block #34139284
    const liveTxHash =
      "0xd20fad2767151d959e517411ab390c3ad60983144b1d21ef59d97bc279fb7834" as const;

    const audit = await auditTransactionFee(rpc, liveTxHash, {
      registryAddress: ATLANTIC_DEFAULTS.sponsorRegistryAddress,
    });

    expect(audit.isSponsored0x53).toBe(true);
    expect(audit.attributionClass).toBe("SPONSORED_SUCCESS");
    expect(audit.feeBearerRole).toBe("SPONSOR_VAULT");
    expect(audit.feeBearer.toLowerCase()).toBe(
      ATLANTIC_DEFAULTS.warmupSponsorAddress.toLowerCase()
    );
    expect(audit.feeOwedWei).toBe(60_527_000_000_000n);
    expect(audit.senderPaidGasWei).toBe(0n);
    expect(audit.vaultBlockDebitWei).toBe(60_527_000_000_000n);
    expect(audit.payerLogCount).toBe(1);
    expect(audit.reconciled).toBe(true);
  }, 20_000);
});
