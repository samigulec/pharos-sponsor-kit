import dotenv from "dotenv";
import type { Address, Hex } from "viem";

dotenv.config({ quiet: true });

export interface PharosConfig {
  rpcUrl: string;
  chainId: number;
  explorerUrl: string;
  sponsorRegistryAddress: Address;
  warmupSponsorAddress: Address;
  coreSponsorAddress: Address;
  referenceAppAddress?: Address;
  referenceAppFunctionSig: string;
  microPoolSponsorAddress?: Address;
  accountAPrivateKey?: Hex;
  accountBPrivateKey?: Hex;
  accountCPrivateKey?: Hex;
  warmupPrivateKey?: Hex;
  accountAPayerData: Hex;
  accountBPayerData: Hex;
  accountCPayerData: Hex;
  guardMaxGasLimit: bigint;
  guardWaterLevelWarnRatio: number;
  guardBlockMaxTxCount: bigint;
  guardBlockMaxGasLimit: bigint;
}

export const ATLANTIC_DEFAULTS = {
  rpcUrl: "https://atlantic.dplabs-internal.com/",
  chainId: 688689,
  explorerUrl: "https://atlantic.pharosscan.xyz",
  sponsorRegistryAddress: "0x6971878d08a820dcd2ac83a879752788ade4f6c5" as Address,
  warmupSponsorAddress: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356" as Address,
  coreSponsorAddress: "0xfa219F1493D5ee63cEbC266327E40F0A299D431B" as Address,
  targetedSponsorAddress: "0x78e4F60a08118F57b63f063bAC296cC38a4adA66" as Address,
  referenceAppAddress: "0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983" as Address,
  referenceAppFunctionSig: "run(uint256)",
} as const;

function optionalAddress(v: string | undefined): Address | undefined {
  if (!v || !v.trim()) return undefined;
  return v.trim() as Address;
}

function optionalHex(v: string | undefined): Hex | undefined {
  if (!v || !v.trim()) return undefined;
  const trimmed = v.trim();
  return (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as Hex;
}

export function loadConfig(): PharosConfig {
  return {
    rpcUrl: process.env.PHAROS_RPC_URL?.trim() || ATLANTIC_DEFAULTS.rpcUrl,
    chainId: Number(process.env.PHAROS_CHAIN_ID || ATLANTIC_DEFAULTS.chainId),
    explorerUrl: (process.env.PHAROS_EXPLORER_URL?.trim() || ATLANTIC_DEFAULTS.explorerUrl).replace(/\/$/, ""),
    sponsorRegistryAddress: (process.env.SPONSOR_REGISTRY_ADDRESS?.trim() ||
      ATLANTIC_DEFAULTS.sponsorRegistryAddress) as Address,
    warmupSponsorAddress: (process.env.WARMUP_SPONSOR_ADDRESS?.trim() ||
      ATLANTIC_DEFAULTS.warmupSponsorAddress) as Address,
    coreSponsorAddress: (process.env.CORE_SPONSOR_ADDRESS?.trim() ||
      ATLANTIC_DEFAULTS.coreSponsorAddress) as Address,
    referenceAppAddress:
      optionalAddress(process.env.REFERENCE_APP_ADDRESS) ?? ATLANTIC_DEFAULTS.referenceAppAddress,
    referenceAppFunctionSig:
      process.env.REFERENCE_APP_FUNCTION_SIG?.trim() || ATLANTIC_DEFAULTS.referenceAppFunctionSig,
    microPoolSponsorAddress: optionalAddress(process.env.MICRO_POOL_SPONSOR_ADDRESS),
    accountAPrivateKey: optionalHex(process.env.ACCOUNT_A_PRIVATE_KEY),
    accountBPrivateKey: optionalHex(process.env.ACCOUNT_B_PRIVATE_KEY),
    accountCPrivateKey: optionalHex(process.env.ACCOUNT_C_PRIVATE_KEY),
    // Never fall back to ACCOUNT_A_PRIVATE_KEY so Step 2 challenge accounts stay untouched during Step 1 warmup.
    warmupPrivateKey: optionalHex(process.env.WARMUP_PRIVATE_KEY),
    accountAPayerData: optionalHex(process.env.ACCOUNT_A_PAYER_DATA) ?? "0x",
    accountBPayerData: optionalHex(process.env.ACCOUNT_B_PAYER_DATA) ?? "0x",
    accountCPayerData: optionalHex(process.env.ACCOUNT_C_PAYER_DATA) ?? "0x",
    guardMaxGasLimit: BigInt(process.env.GUARD_MAX_GAS_LIMIT || "500000"),
    guardWaterLevelWarnRatio: Number(process.env.GUARD_WATER_LEVEL_WARN_RATIO || "1.25"),
    guardBlockMaxTxCount: BigInt(process.env.GUARD_BLOCK_MAX_TX_COUNT || "1000"),
    guardBlockMaxGasLimit: BigInt(process.env.GUARD_BLOCK_MAX_GAS_LIMIT || "30000000"),
  };
}

export function explorerTxUrl(config: Pick<PharosConfig, "explorerUrl">, txHash: string): string {
  return `${config.explorerUrl}/tx/${txHash}`;
}
