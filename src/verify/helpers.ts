import fs from "node:fs";
import path from "node:path";
import {
  encodeFunctionData,
  parseAbiItem,
  type Address,
  type Hex,
  createWalletClient,
  http,
  defineChain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PharosConfig } from "../config.js";
import type { PharosRpcClientLike } from "../rpc.js";
import { signSponsoredTx, type SponsoredTxUnsigned } from "../tx0x53.js";

export function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function writeJsonArtifact(relPath: string, data: unknown): string {
  const fullPath = path.resolve(process.cwd(), relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, JSON.stringify(data, bigIntReplacer, 2) + "\n", "utf8");
  return fullPath;
}

export function readJsonArtifact<T>(relPath: string): T | null {
  const fullPath = path.resolve(process.cwd(), relPath);
  if (!fs.existsSync(fullPath)) return null;
  return JSON.parse(fs.readFileSync(fullPath, "utf8")) as T;
}

export function requireEnvKey(val: Hex | undefined, name: string): Hex {
  if (!val) {
    throw new Error(`Missing required environment variable ${name}. Populate .env from .env.example first.`);
  }
  return val;
}

export function requireEnvAddress(val: Address | undefined, name: string): Address {
  if (!val) {
    throw new Error(`Missing required environment variable ${name}. Populate .env from .env.example first.`);
  }
  return val;
}

/**
 * Encode a call to the reference app function (defaults to `submit(uint256)`).
 */
export function encodeReferenceAppCall(functionSig: string, argValue: bigint): Hex {
  const sig = functionSig.startsWith("function ") ? functionSig : `function ${functionSig}`;
  const abiItem = parseAbiItem(sig);
  if (abiItem.type !== "function") {
    throw new Error(`Invalid function signature: ${functionSig}`);
  }
  return encodeFunctionData({
    abi: [abiItem],
    functionName: abiItem.name,
    args: [argValue],
  });
}

export async function getRecommendedFees(rpc: PharosRpcClientLike): Promise<{
  baseFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
}> {
  const [block, gasPrice] = await Promise.all([
    rpc.getBlock("latest"),
    rpc.getGasPrice(),
  ]);
  const baseFee = block.baseFeePerGas > 0n ? block.baseFeePerGas : gasPrice > 0n ? gasPrice : 1_000_000_000n;
  // Atlantic defaults to 0 tip and 1 gwei base fee; keeping maxFeePerGas tight avoids over-reserving quota.
  const maxPriorityFeePerGas = 0n;
  const maxFeePerGas = baseFee >= 1_000_000_000n ? baseFee : 1_000_000_000n;
  return { baseFeePerGas: baseFee, maxPriorityFeePerGas, maxFeePerGas };
}

export async function buildAndSendSponsoredTx(
  rpc: PharosRpcClientLike,
  config: PharosConfig,
  params: {
    senderPrivateKey: Hex;
    payer: Address;
    payerData: Hex;
    to: Address | null;
    data: Hex;
    value?: bigint;
    gasLimit?: bigint;
    nonce?: bigint;
  }
): Promise<{
  sender: Address;
  unsigned: SponsoredTxUnsigned;
  rawTx: Hex;
  txHash: Hex;
  rpcAccepted: boolean;
  rpcError?: string;
}> {
  const account = privateKeyToAccount(params.senderPrivateKey);
  const [nonce, fees] = await Promise.all([
    params.nonce !== undefined ? Promise.resolve(params.nonce) : rpc.getTransactionCount(account.address, "pending"),
    getRecommendedFees(rpc),
  ]);

  const unsigned: SponsoredTxUnsigned = {
    chainId: BigInt(config.chainId),
    nonce,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    maxFeePerGas: fees.maxFeePerGas,
    gasLimit: params.gasLimit ?? 250_000n,
    to: params.to,
    value: params.value ?? 0n,
    data: params.data,
    accessList: [],
    payer: params.payer,
    payerData: params.payerData,
  };

  const signed = await signSponsoredTx(unsigned, params.senderPrivateKey);
  try {
    const returnedHash = await rpc.sendRawTransaction(signed.rawTx);
    return {
      sender: account.address,
      unsigned,
      rawTx: signed.rawTx,
      txHash: returnedHash,
      rpcAccepted: true,
    };
  } catch (err) {
    return {
      sender: account.address,
      unsigned,
      rawTx: signed.rawTx,
      txHash: signed.txHash,
      rpcAccepted: false,
      rpcError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Broadcast a standard self-paid EIP-1559 transaction (used for Boundary B direct willPay calls).
 */
export async function sendSelfPaidDirectTx(
  config: PharosConfig,
  senderPrivateKey: Hex,
  params: { to: Address; data: Hex; value?: bigint; gas?: bigint }
): Promise<Hex> {
  const account = privateKeyToAccount(senderPrivateKey);
  const chain = defineChain({
    id: config.chainId,
    name: "Pharos Atlantic Testnet",
    nativeCurrency: { name: "PHRS", symbol: "PHRS", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });

  const wallet = createWalletClient({
    account,
    chain,
    transport: http(config.rpcUrl),
  });

  return wallet.sendTransaction({
    to: params.to,
    data: params.data,
    value: params.value ?? 0n,
    gas: params.gas ?? 200_000n,
  });
}
