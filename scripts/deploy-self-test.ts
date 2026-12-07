#!/usr/bin/env tsx
/**
 * Self-Deployment Helper (`npm run deploy:self`):
 * Deploys `ReferenceCounter` and `GuardedPolicySponsor` (ISponsor 0x1e0cf379 + IERC165)
 * onto Pharos Atlantic Testnet, configures selector allowlist + quotas for Account A/B/C,
 * and optionally locks PHRS in SponsorRegistry so anyone can independently reproduce all
 * boundary tests without assigned challenge accounts.
 */
import fs from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  formatEther,
  http,
  parseEther,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";

function loadArtifact(name: string): { abi: readonly unknown[]; bytecode: Hex } {
  const file = path.resolve(process.cwd(), "artifacts", "build", `${name}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(`Missing compiled artifact ${file}. Run \`npm run compile:contracts\` first.`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as { abi: readonly unknown[]; bytecode: Hex };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const deployerKey = (process.env.DEPLOYER_PRIVATE_KEY?.trim() || config.accountAPrivateKey) as Hex | undefined;
  if (!deployerKey) {
    throw new Error("Set DEPLOYER_PRIVATE_KEY (or ACCOUNT_A_PRIVATE_KEY) in .env to self-deploy.");
  }

  const lockAmountPhrs = process.env.SELF_SPONSOR_LOCK_PHRS?.trim() || "0";
  const account = privateKeyToAccount(deployerKey);

  const chain = defineChain({
    id: config.chainId,
    name: "Pharos Atlantic Testnet",
    nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });

  const publicClient = createPublicClient({ chain, transport: http(config.rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(config.rpcUrl) });

  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`Deployer: ${account.address} (balance: ${formatEther(balance)} PHRS)`);

  const refArtifact = loadArtifact("ReferenceCounter");
  const sponsorArtifact = loadArtifact("GuardedPolicySponsor");

  // 1. Deploy ReferenceCounter
  console.log("Deploying ReferenceCounter...");
  const refHash = await walletClient.deployContract({
    abi: refArtifact.abi,
    bytecode: refArtifact.bytecode,
    args: [],
  });
  const refReceipt = await publicClient.waitForTransactionReceipt({ hash: refHash });
  const refAddress = refReceipt.contractAddress as Address;
  console.log(`  ReferenceCounter deployed at: ${refAddress} (tx: ${refHash})`);

  // 2. Deploy GuardedPolicySponsor
  console.log("Deploying GuardedPolicySponsor...");
  const sponsorHash = await walletClient.deployContract({
    abi: sponsorArtifact.abi,
    bytecode: sponsorArtifact.bytecode,
    args: [
      config.sponsorRegistryAddress,
      500_000n, // maxGasLimit
      50_000_000_000n, // maxFeePerGasCap (50 gwei)
      0n, // cooldownSeconds
      false, // allowNonZeroValue = false
    ],
  });
  const sponsorReceipt = await publicClient.waitForTransactionReceipt({ hash: sponsorHash });
  const sponsorAddress = sponsorReceipt.contractAddress as Address;
  console.log(`  GuardedPolicySponsor deployed at: ${sponsorAddress} (tx: ${sponsorHash})`);

  // 3. Allowlist `submit(uint256)` on ReferenceCounter
  const submitSelector = toFunctionSelector("submit(uint256)");
  const allowHash = await walletClient.writeContract({
    address: sponsorAddress,
    abi: sponsorArtifact.abi,
    functionName: "setAllowedSelector",
    args: [refAddress, submitSelector, true],
  });
  await publicClient.waitForTransactionReceipt({ hash: allowHash });
  console.log(`  Allowlisted submit(uint256) (${submitSelector}) on ReferenceCounter`);

  // 4. Configure A/B quotas if keys are present (C remains 0)
  const assignQuota = async (label: string, key: Hex | undefined, quota: bigint) => {
    if (!key) return;
    const addr = privateKeyToAccount(key).address;
    const h = await walletClient.writeContract({
      address: sponsorAddress,
      abi: sponsorArtifact.abi,
      functionName: "setQuota",
      args: [addr, quota],
    });
    await publicClient.waitForTransactionReceipt({ hash: h });
    console.log(`  Set quota for ${label} (${addr}) = ${quota}`);
  };

  await assignQuota("Account A", config.accountAPrivateKey, 10n);
  await assignQuota("Account B", config.accountBPrivateKey, 10n);

  // 5. Optional lock in SponsorRegistry (exercises 3-probe ERC-165 check!)
  if (Number(lockAmountPhrs) > 0) {
    const lockHash = await walletClient.writeContract({
      address: sponsorAddress,
      abi: sponsorArtifact.abi,
      functionName: "fundAndLock",
      args: [],
      value: parseEther(lockAmountPhrs),
    });
    await publicClient.waitForTransactionReceipt({ hash: lockHash });
    console.log(`  Locked ${lockAmountPhrs} PHRS into SponsorRegistry via fundAndLock() (tx: ${lockHash})`);
  }

  console.log("\nAdd these lines to .env to run against your self-deployed sponsor:");
  console.log(`CORE_SPONSOR_ADDRESS=${sponsorAddress}`);
  console.log(`REFERENCE_APP_ADDRESS=${refAddress}`);
  console.log(`REFERENCE_APP_FUNCTION_SIG=submit(uint256)`);
}

main().catch((err) => {
  console.error("DEPLOY ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
