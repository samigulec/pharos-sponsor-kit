import { formatEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ATLANTIC_DEFAULTS, type PharosConfig } from "../config.js";
import type { PharosRpcClient } from "../rpc.js";
import { auditSponsorContract } from "../sponsorVerify.js";
import { encodeReferenceAppCall } from "./helpers.js";

export interface DoctorCheck {
  name: string;
  status: "PASS" | "WARN" | "FAIL";
  detail: string;
}

export interface DoctorReport {
  checkedAt: string;
  readyForLiveVerification: boolean;
  checks: DoctorCheck[];
}

/**
 * Zero-cost pre-run diagnostics (`npm run doctor`):
 * Verifies RPC, Chain ID, SponsorRegistry, FaucetSponsor, TargetedSponsor, assigned A/B/C accounts,
 * activation status, and ReferenceApp behavior (arg=1 succeeds, arg=0 reverts) BEFORE spending any fixed quota.
 */
export async function runDoctor(rpc: PharosRpcClient, config: PharosConfig): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: "PASS" | "WARN" | "FAIL", detail: string) =>
    checks.push({ name, status, detail });

  // 1. RPC connectivity, latency & rate-limit warning
  const t0 = Date.now();
  try {
    const [chainId, block] = await Promise.all([rpc.getChainId(), rpc.getBlock("latest")]);
    const ms = Date.now() - t0;
    if (Number(chainId) !== config.chainId) {
      add("RPC_CHAIN_ID", "FAIL", `Expected chainId ${config.chainId}, got ${chainId}.`);
    } else {
      add(
        "RPC_CONNECTIVITY",
        "PASS",
        `Connected to Atlantic Testnet (chainId=${chainId}, block=#${block.number}, latency=${ms}ms).`
      );
    }
    if (config.rpcUrl.includes(ATLANTIC_DEFAULTS.rpcUrl.replace(/\/$/, ""))) {
      add(
        "RPC_ENDPOINT_TIER",
        "WARN",
        "Using public RPC (500 req / 5 min limit). Set PHAROS_RPC_URL in .env to your Alchemy/ZAN endpoint before full verification."
      );
    } else {
      add("RPC_ENDPOINT_TIER", "PASS", "Using dedicated private RPC endpoint.");
    }
  } catch (err) {
    add("RPC_CONNECTIVITY", "FAIL", `RPC unreachable: ${err instanceof Error ? err.message : String(err)}`);
    return { checkedAt: new Date().toISOString(), readyForLiveVerification: false, checks };
  }

  // 2. Audit WarmupSponsor & CoreSponsor
  const [warmupAudit, coreAudit] = await Promise.all([
    auditSponsorContract(rpc, config.warmupSponsorAddress, {
      registryAddress: config.sponsorRegistryAddress,
      chainId: BigInt(config.chainId),
    }),
    auditSponsorContract(rpc, config.coreSponsorAddress, {
      registryAddress: config.sponsorRegistryAddress,
      chainId: BigInt(config.chainId),
    }),
  ]);

  add(
    "WARMUP_SPONSOR",
    warmupAudit.sponsorshipReady ? "PASS" : "FAIL",
    `FaucetSponsor ${warmupAudit.sponsor}: locked=${formatEther(warmupAudit.vault.lockedBalance)} PHRS, willPay=${warmupAudit.hasWillPaySelector ? "OK" : "MISSING"}.`
  );
  add(
    "CORE_SPONSOR",
    coreAudit.sponsorshipReady ? "PASS" : "FAIL",
    `ChallengeSponsor ${coreAudit.sponsor}: locked=${formatEther(coreAudit.vault.lockedBalance)} PHRS, willPay=${coreAudit.hasWillPaySelector ? "OK" : "MISSING"}.`
  );

  // 3. Check Reference App behavior (arg=1 succeeds, arg=0 reverts)
  if (!config.referenceAppAddress) {
    add(
      "REFERENCE_APP",
      "WARN",
      "REFERENCE_APP_ADDRESS not set in .env yet (fill in from Campaign Quickstart or run `npm run deploy:self`)."
    );
  } else {
    const code = await rpc.getCode(config.referenceAppAddress, "latest");
    if (code === "0x" || code.length <= 2) {
      add("REFERENCE_APP", "FAIL", `No contract bytecode at REFERENCE_APP_ADDRESS=${config.referenceAppAddress}.`);
    } else {
      const sampleFrom: Address = config.accountAPrivateKey
        ? privateKeyToAccount(config.accountAPrivateKey).address
        : "0x000000000000000000000000000000000000dEaD";
      const [okCall, revCall] = await Promise.all([
        rpc.call({
          from: sampleFrom,
          to: config.referenceAppAddress,
          data: encodeReferenceAppCall(config.referenceAppFunctionSig, 1n),
        }),
        rpc.call({
          from: sampleFrom,
          to: config.referenceAppAddress,
          data: encodeReferenceAppCall(config.referenceAppFunctionSig, 0n),
        }),
      ]);
      if (okCall.ok && !revCall.ok) {
        add(
          "REFERENCE_APP",
          "PASS",
          `ReferenceApp ${config.referenceAppAddress} verified: ${config.referenceAppFunctionSig}(1) succeeds and (0) reverts as specified.`
        );
      } else {
        add(
          "REFERENCE_APP",
          "WARN",
          `ReferenceApp ${config.referenceAppAddress} unexpected simulation (arg=1 ok=${okCall.ok}, arg=0 ok=${revCall.ok}). Check REFERENCE_APP_FUNCTION_SIG.`
        );
      }
    }
  }

  // 4. Check assigned Account A / B / C keys, balances, nonces, and quotas (never print private keys!)
  const accounts: Array<{ label: string; key?: `0x${string}` }> = [
    { label: "ACCOUNT_A", key: config.accountAPrivateKey },
    { label: "ACCOUNT_B", key: config.accountBPrivateKey },
    { label: "ACCOUNT_C", key: config.accountCPrivateKey },
  ];

  for (const acc of accounts) {
    if (!acc.key) {
      add(acc.label, "WARN", `${acc.label}_PRIVATE_KEY not configured in .env yet.`);
      continue;
    }
    try {
      const address = privateKeyToAccount(acc.key).address;
      const [bal, nonce, quotaCore, quotaWarmup] = await Promise.all([
        rpc.getBalance(address, "latest"),
        rpc.getTransactionCount(address, "latest"),
        rpc.tryReadSponsorQuota(config.coreSponsorAddress, address, "latest"),
        rpc.tryReadSponsorQuota(config.warmupSponsorAddress, address, "latest"),
      ]);
      const activated = bal > 0n || nonce > 0n;
      const quotaSummary = [
        quotaCore ? `core.${quotaCore.method}=${quotaCore.value}` : null,
        quotaWarmup ? `faucet.${quotaWarmup.method}=${quotaWarmup.value}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      add(
        acc.label,
        activated ? "PASS" : "WARN",
        `${address} | balance=${formatEther(bal)} PHRS | nonce=${nonce} | activated=${activated}${quotaSummary ? ` | ${quotaSummary}` : ""}`
      );
    } catch (err) {
      add(acc.label, "FAIL", `Invalid private key format for ${acc.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const readyForLiveVerification =
    !checks.some((c) => c.status === "FAIL") &&
    Boolean(config.referenceAppAddress && config.accountAPrivateKey && config.accountBPrivateKey && config.accountCPrivateKey);

  return {
    checkedAt: new Date().toISOString(),
    readyForLiveVerification,
    checks,
  };
}
