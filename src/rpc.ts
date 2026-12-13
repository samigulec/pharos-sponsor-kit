import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  hexToBigInt,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import {
  ERC165_INTERFACE_ID,
  ERC165_INVALID_ID,
  WILL_PAY_SELECTOR,
  encodeWillPayCalldata,
  type PaymentContextStruct,
} from "./tx0x53.js";

export const SPONSOR_REGISTRY_ABI = parseAbi([
  "function lockedBalanceOf(address payer) view returns (uint256)",
  "function maxGasPriceOf(address payer) view returns (uint256)",
  "function withdrawalOf(address payer) view returns (uint256 amount, uint256 unlockTime)",
  "function paused() view returns (bool)",
  "function cfg() view returns (address)",
]);

export const ERC165_ABI = parseAbi([
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
]);

export const SPONSOR_VIEW_ABI = parseAbi([
  "function registry() view returns (address)",
  "function lockedBalance() view returns (uint256)",
  "function remainingBudgetWei(address account) view returns (uint256)",
  "function allowanceOf(address account) view returns (uint256)",
  "function sponsoredTarget(address account) view returns (address)",
  "function quotaOf(address account) view returns (uint256)",
  "function usedCountOf(address account) view returns (uint256)",
  "function maxGasLimitPerTx() view returns (uint64)",
]);

export const CHALLENGE_DECISION_NAMES = [
  "Approved",
  "Paused",
  "WrongChain",
  "SenderMismatch",
  "NotSingleCall",
  "WrongTarget",
  "NonZeroValue",
  "WrongSelector",
  "GasLimitTooHigh",
  "InsufficientBudget",
] as const;

export const CHECK_PAYMENT_ABI = [
  {
    type: "function",
    name: "checkPayment",
    stateMutability: "view",
    inputs: [
      {
        name: "ctx",
        type: "tuple",
        components: [
          { name: "chainId", type: "uint256" },
          { name: "sender", type: "address" },
          { name: "nonce", type: "uint64" },
          { name: "gasLimit", type: "uint64" },
          { name: "maxFeePerGas", type: "uint256" },
          { name: "maxPriorityFeePerGas", type: "uint256" },
          {
            name: "calls",
            type: "tuple[]",
            components: [
              { name: "to", type: "address" },
              { name: "value", type: "uint256" },
              { name: "data", type: "bytes" },
            ],
          },
          { name: "payerData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "decision", type: "uint8" },
      { name: "reserveWei", type: "uint256" },
      { name: "remainingWei", type: "uint256" },
    ],
  },
] as const;

export interface ChallengePolicyPreview {
  decisionCode: number;
  decisionName: string;
  approved: boolean;
  reserveWei: bigint;
  remainingWei: bigint;
}

export interface RpcBlock {
  number: bigint;
  timestamp: bigint;
  baseFeePerGas: bigint;
  gasLimit: bigint;
  hash: Hex;
}

export interface RpcTransaction {
  hash: Hex;
  type: Hex;
  from: Address;
  to: Address | null;
  nonce: bigint;
  value: bigint;
  gas: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  input: Hex;
  blockNumber: bigint | null;
  transactionIndex: number | null;
  /** Pharos 0x53 transaction fields (when returned by node RPC). */
  payer?: Address;
  payerData?: Hex;
  raw: Record<string, unknown>;
}

export interface RpcLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  logIndex: number;
}

export interface RpcReceipt {
  transactionHash: Hex;
  type: Hex;
  from: Address;
  to: Address | null;
  /** Optional payer field exposed by Pharos Atlantic RPC receipts for 0x53 txs. */
  payer?: Address;
  blockNumber: bigint;
  blockHash: Hex;
  transactionIndex: number;
  status: 0 | 1;
  gasUsed: bigint;
  cumulativeGasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: RpcLog[];
  raw: Record<string, unknown>;
}

export interface VaultState {
  registryAddress: Address;
  registryPaused: boolean;
  payer: Address;
  lockedBalance: bigint;
  maxGasPriceWei?: bigint;
  withdrawPendingAmount: bigint;
  withdrawUnlockTime: bigint;
  blockTag: string;
}

export interface Erc165ProbeResult {
  hasCode: boolean;
  erc165Supported: boolean;
  invalidIdRejected: boolean;
  isponsorSupported: boolean;
  compliant: boolean;
  details: string[];
}

export interface CallResult {
  ok: boolean;
  data?: Hex;
  errorMessage?: string;
  errorData?: Hex;
}

export class RpcError extends Error {
  readonly code: number;
  readonly data?: Hex;

  constructor(code: number, message: string, data?: Hex) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export function formatBlockTag(blockTag: bigint | "latest" | "pending" = "latest"): string {
  if (typeof blockTag === "bigint") {
    return `0x${blockTag.toString(16)}`;
  }
  return blockTag;
}

const CANONICAL_TRUE = "0x0000000000000000000000000000000000000000000000000000000000000001";
const CANONICAL_FALSE = "0x0000000000000000000000000000000000000000000000000000000000000000";

export function isCanonicalTrue(hex: Hex | undefined): boolean {
  return hex?.toLowerCase() === CANONICAL_TRUE;
}

export function isCanonicalFalse(hex: Hex | undefined): boolean {
  return hex?.toLowerCase() === CANONICAL_FALSE;
}

export interface PharosRpcClientLike {
  getChainId(): Promise<bigint>;
  getBlockNumber(): Promise<bigint>;
  getBlock(blockTag?: bigint | "latest"): Promise<RpcBlock>;
  getBalance(address: Address, blockTag?: bigint | "latest"): Promise<bigint>;
  getTransactionCount(address: Address, blockTag?: bigint | "latest" | "pending"): Promise<bigint>;
  getCode(address: Address, blockTag?: bigint | "latest"): Promise<Hex>;
  getStorageAt?(address: Address, slot: Hex, blockTag?: bigint | "latest"): Promise<Hex>;
  getGasPrice(): Promise<bigint>;
  getMaxPriorityFeePerGas(): Promise<bigint>;
  call(
    tx: { from?: Address; to: Address; data?: Hex; value?: bigint; gas?: bigint },
    blockTag?: bigint | "latest"
  ): Promise<CallResult>;
  estimateGas(tx: { from?: Address; to?: Address | null; data?: Hex; value?: bigint }): Promise<bigint>;
  sendRawTransaction(rawTx: Hex): Promise<Hex>;
  getTransactionByHash(txHash: Hex): Promise<RpcTransaction | null>;
  getTransactionReceipt(txHash: Hex): Promise<RpcReceipt | null>;
  waitForReceipt(txHash: Hex, timeoutMs?: number, pollIntervalMs?: number): Promise<RpcReceipt>;
  getVaultState(registryAddress: Address, payer: Address, blockTag?: bigint | "latest"): Promise<VaultState>;
  probeErc165Sponsor(payer: Address, blockTag?: bigint | "latest"): Promise<Erc165ProbeResult>;
  simulateWillPay(
    payer: Address,
    ctx: PaymentContextStruct,
    blockTag?: bigint | "latest"
  ): Promise<{
    call: CallResult;
    canonicalTrue: boolean;
    canonicalFalse: boolean;
    estimatedGas?: bigint;
  }>;
  tryReadSponsorQuota(
    sponsor: Address,
    account: Address,
    blockTag?: bigint | "latest"
  ): Promise<{ method: string; value: bigint } | null>;
  tryReadSponsorRegistry(sponsor: Address, blockTag?: bigint | "latest"): Promise<Address | null>;
  tryCheckChallengePayment?(
    sponsor: Address,
    ctx: PaymentContextStruct,
    blockTag?: bigint | "latest"
  ): Promise<ChallengePolicyPreview | null>;
  tryReadMaxGasLimitPerTx?(
    sponsor: Address,
    blockTag?: bigint | "latest"
  ): Promise<bigint | null>;
}

export class PharosRpcClient implements PharosRpcClientLike {
  readonly rpcUrl: string;
  private reqId = 1;
  private readonly maxRetries: number;

  constructor(rpcUrl: string, options?: { maxRetries?: number }) {
    this.rpcUrl = rpcUrl;
    this.maxRetries = options?.maxRetries ?? 3;
  }

  async request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetch(this.rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: this.reqId++,
            method,
            params,
          }),
        });

        if (res.status === 429 || res.status >= 500) {
          throw new Error(`HTTP ${res.status}: ${res.statusText}`);
        }

        const payload = (await res.json()) as {
          result?: T;
          error?: { code?: number; message?: string; data?: Hex };
        };

        if (payload.error) {
          throw new RpcError(
            payload.error.code ?? -32000,
            payload.error.message ?? "Unknown JSON-RPC error",
            payload.error.data
          );
        }

        return payload.result as T;
      } catch (err) {
        if (err instanceof RpcError) {
          // Do not retry deterministic execution/validation RPC errors
          throw err;
        }
        lastError = err;
        if (attempt < this.maxRetries) {
          const delayMs = 350 * 2 ** attempt;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    throw lastError;
  }

  async getChainId(): Promise<bigint> {
    const hex = await this.request<Hex>("eth_chainId");
    return hexToBigInt(hex);
  }

  async getBlockNumber(): Promise<bigint> {
    const hex = await this.request<Hex>("eth_blockNumber");
    return hexToBigInt(hex);
  }

  async getBlock(blockTag: bigint | "latest" = "latest"): Promise<RpcBlock> {
    const raw = await this.request<Record<string, Hex>>("eth_getBlockByNumber", [
      formatBlockTag(blockTag),
      false,
    ]);
    if (!raw) throw new Error(`Block not found: ${String(blockTag)}`);
    return {
      number: hexToBigInt(raw.number),
      timestamp: hexToBigInt(raw.timestamp),
      baseFeePerGas: raw.baseFeePerGas ? hexToBigInt(raw.baseFeePerGas) : 0n,
      gasLimit: hexToBigInt(raw.gasLimit),
      hash: raw.hash,
    };
  }

  async getBalance(address: Address, blockTag: bigint | "latest" = "latest"): Promise<bigint> {
    const hex = await this.request<Hex>("eth_getBalance", [address, formatBlockTag(blockTag)]);
    return hexToBigInt(hex);
  }

  async getTransactionCount(
    address: Address,
    blockTag: bigint | "latest" | "pending" = "latest"
  ): Promise<bigint> {
    const hex = await this.request<Hex>("eth_getTransactionCount", [
      address,
      formatBlockTag(blockTag),
    ]);
    return hexToBigInt(hex);
  }

  async getCode(address: Address, blockTag: bigint | "latest" = "latest"): Promise<Hex> {
    return this.request<Hex>("eth_getCode", [address, formatBlockTag(blockTag)]);
  }

  async getStorageAt(
    address: Address,
    slot: Hex,
    blockTag: bigint | "latest" = "latest"
  ): Promise<Hex> {
    return this.request<Hex>("eth_getStorageAt", [address, slot, formatBlockTag(blockTag)]);
  }

  async getGasPrice(): Promise<bigint> {
    const hex = await this.request<Hex>("eth_gasPrice");
    return hexToBigInt(hex);
  }

  async getMaxPriorityFeePerGas(): Promise<bigint> {
    try {
      const hex = await this.request<Hex>("eth_maxPriorityFeePerGas");
      return hexToBigInt(hex);
    } catch {
      return 1_000_000_000n;
    }
  }

  async call(
    tx: { from?: Address; to: Address; data?: Hex; value?: bigint; gas?: bigint },
    blockTag: bigint | "latest" = "latest"
  ): Promise<CallResult> {
    const callObj: Record<string, string> = { to: tx.to };
    if (tx.from) callObj.from = tx.from;
    if (tx.data) callObj.data = tx.data;
    if (tx.value !== undefined) callObj.value = `0x${tx.value.toString(16)}`;
    if (tx.gas !== undefined) callObj.gas = `0x${tx.gas.toString(16)}`;

    try {
      const data = await this.request<Hex>("eth_call", [callObj, formatBlockTag(blockTag)]);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof RpcError) {
        return { ok: false, errorMessage: err.message, errorData: err.data };
      }
      return { ok: false, errorMessage: err instanceof Error ? err.message : String(err) };
    }
  }

  async estimateGas(tx: {
    from?: Address;
    to?: Address | null;
    data?: Hex;
    value?: bigint;
  }): Promise<bigint> {
    const callObj: Record<string, string> = {};
    if (tx.from) callObj.from = tx.from;
    if (tx.to) callObj.to = tx.to;
    if (tx.data) callObj.data = tx.data;
    if (tx.value !== undefined) callObj.value = `0x${tx.value.toString(16)}`;
    const hex = await this.request<Hex>("eth_estimateGas", [callObj]);
    return hexToBigInt(hex);
  }

  async sendRawTransaction(rawTx: Hex): Promise<Hex> {
    return this.request<Hex>("eth_sendRawTransaction", [rawTx]);
  }

  async getTransactionByHash(txHash: Hex): Promise<RpcTransaction | null> {
    const raw = await this.request<Record<string, unknown> | null>("eth_getTransactionByHash", [
      txHash,
    ]);
    if (!raw) return null;

    const payerRaw = (raw.payer ?? raw.sponsor ?? raw.feePayer) as string | undefined;
    const payerDataRaw = (raw.payerData ?? raw.payer_data) as Hex | undefined;

    return {
      hash: raw.hash as Hex,
      type: (raw.type as Hex) ?? "0x0",
      from: getAddress(raw.from as string),
      to: raw.to ? getAddress(raw.to as string) : null,
      nonce: hexToBigInt(raw.nonce as Hex),
      value: hexToBigInt(raw.value as Hex),
      gas: hexToBigInt(raw.gas as Hex),
      gasPrice: raw.gasPrice ? hexToBigInt(raw.gasPrice as Hex) : undefined,
      maxFeePerGas: raw.maxFeePerGas ? hexToBigInt(raw.maxFeePerGas as Hex) : undefined,
      maxPriorityFeePerGas: raw.maxPriorityFeePerGas
        ? hexToBigInt(raw.maxPriorityFeePerGas as Hex)
        : undefined,
      input: (raw.input as Hex) ?? "0x",
      blockNumber: raw.blockNumber ? hexToBigInt(raw.blockNumber as Hex) : null,
      transactionIndex:
        raw.transactionIndex !== null && raw.transactionIndex !== undefined
          ? Number(hexToBigInt(raw.transactionIndex as Hex))
          : null,
      payer: payerRaw ? getAddress(payerRaw) : undefined,
      payerData: payerDataRaw,
      raw,
    };
  }

  async getTransactionReceipt(txHash: Hex): Promise<RpcReceipt | null> {
    const raw = await this.request<Record<string, unknown> | null>("eth_getTransactionReceipt", [
      txHash,
    ]);
    if (!raw) return null;
    const logsRaw = (raw.logs as Array<Record<string, unknown>>) ?? [];
    const payerRaw = (raw.payer ?? raw.sponsor ?? raw.feePayer) as string | undefined;
    return {
      transactionHash: raw.transactionHash as Hex,
      type: (raw.type as Hex) ?? "0x0",
      from: getAddress(raw.from as string),
      to: raw.to ? getAddress(raw.to as string) : null,
      payer: payerRaw ? getAddress(payerRaw) : undefined,
      blockNumber: hexToBigInt(raw.blockNumber as Hex),
      blockHash: raw.blockHash as Hex,
      transactionIndex: Number(hexToBigInt(raw.transactionIndex as Hex)),
      status: hexToBigInt(raw.status as Hex) === 1n ? 1 : 0,
      gasUsed: hexToBigInt(raw.gasUsed as Hex),
      cumulativeGasUsed: hexToBigInt(raw.cumulativeGasUsed as Hex),
      effectiveGasPrice: raw.effectiveGasPrice ? hexToBigInt(raw.effectiveGasPrice as Hex) : 0n,
      logs: logsRaw.map((l) => ({
        address: getAddress(l.address as string),
        topics: (l.topics as Hex[]) ?? [],
        data: (l.data as Hex) ?? "0x",
        logIndex: Number(hexToBigInt(l.logIndex as Hex)),
      })),
      raw,
    };
  }

  async waitForReceipt(txHash: Hex, timeoutMs = 45_000, pollIntervalMs = 1_200): Promise<RpcReceipt> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const receipt = await this.getTransactionReceipt(txHash);
      if (receipt) return receipt;
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    throw new Error(`Timed out waiting for receipt of ${txHash} after ${timeoutMs}ms`);
  }

  async getVaultState(
    registryAddress: Address,
    payer: Address,
    blockTag: bigint | "latest" = "latest"
  ): Promise<VaultState> {
    const tag = formatBlockTag(blockTag);
    const [pausedRes, lockedRes, maxGasRes, withdrawRes] = await Promise.all([
      this.call(
        {
          to: registryAddress,
          data: encodeFunctionData({ abi: SPONSOR_REGISTRY_ABI, functionName: "paused" }),
        },
        blockTag
      ),
      this.call(
        {
          to: registryAddress,
          data: encodeFunctionData({
            abi: SPONSOR_REGISTRY_ABI,
            functionName: "lockedBalanceOf",
            args: [payer],
          }),
        },
        blockTag
      ),
      this.call(
        {
          to: registryAddress,
          data: encodeFunctionData({
            abi: SPONSOR_REGISTRY_ABI,
            functionName: "maxGasPriceOf",
            args: [payer],
          }),
        },
        blockTag
      ),
      this.call(
        {
          to: registryAddress,
          data: encodeFunctionData({
            abi: SPONSOR_REGISTRY_ABI,
            functionName: "withdrawalOf",
            args: [payer],
          }),
        },
        blockTag
      ),
    ]);

    const registryPaused =
      pausedRes.ok && pausedRes.data
        ? Boolean(
            decodeFunctionResult({
              abi: SPONSOR_REGISTRY_ABI,
              functionName: "paused",
              data: pausedRes.data,
            })
          )
        : false;

    const lockedBalance =
      lockedRes.ok && lockedRes.data
        ? (decodeFunctionResult({
            abi: SPONSOR_REGISTRY_ABI,
            functionName: "lockedBalanceOf",
            data: lockedRes.data,
          }) as bigint)
        : 0n;

    const maxGasPriceWei =
      maxGasRes.ok && maxGasRes.data && maxGasRes.data.length === 66
        ? (decodeFunctionResult({
            abi: SPONSOR_REGISTRY_ABI,
            functionName: "maxGasPriceOf",
            data: maxGasRes.data,
          }) as bigint)
        : undefined;

    let withdrawPendingAmount = 0n;
    let withdrawUnlockTime = 0n;
    if (withdrawRes.ok && withdrawRes.data) {
      const decoded = decodeFunctionResult({
        abi: SPONSOR_REGISTRY_ABI,
        functionName: "withdrawalOf",
        data: withdrawRes.data,
      }) as readonly [bigint, bigint];
      withdrawPendingAmount = decoded[0];
      withdrawUnlockTime = decoded[1];
    }

    return {
      registryAddress: getAddress(registryAddress),
      registryPaused,
      payer: getAddress(payer),
      lockedBalance,
      maxGasPriceWei,
      withdrawPendingAmount,
      withdrawUnlockTime,
      blockTag: tag,
    };
  }

  async probeErc165Sponsor(
    payer: Address,
    blockTag: bigint | "latest" = "latest"
  ): Promise<Erc165ProbeResult> {
    const code = await this.getCode(payer, blockTag);
    const hasCode = code !== "0x" && code.length > 2;
    if (!hasCode) {
      return {
        hasCode: false,
        erc165Supported: false,
        invalidIdRejected: false,
        isponsorSupported: false,
        compliant: true, // Empty-code EOA payers are exempt from ERC-165 per spec
        details: ["Empty-code EOA payer: exempt from SponsorRegistry ERC-165 probes."],
      };
    }

    const probe = async (id: Hex) =>
      this.call(
        {
          to: payer,
          gas: 30_000n,
          data: encodeFunctionData({
            abi: ERC165_ABI,
            functionName: "supportsInterface",
            args: [id],
          }),
        },
        blockTag
      );

    const [p1, p2, p3] = await Promise.all([
      probe(ERC165_INTERFACE_ID),
      probe(ERC165_INVALID_ID),
      probe(WILL_PAY_SELECTOR),
    ]);

    const erc165Supported = p1.ok && isCanonicalTrue(p1.data);
    const invalidIdRejected = p2.ok && isCanonicalFalse(p2.data);
    const isponsorSupported = p3.ok && isCanonicalTrue(p3.data);
    const compliant = erc165Supported && invalidIdRejected && isponsorSupported;

    const details: string[] = [];
    details.push(
      `Probe 1 supportsInterface(${ERC165_INTERFACE_ID}) == true: ${erc165Supported ? "PASS" : `FAIL (${p1.errorMessage ?? p1.data})`}`
    );
    details.push(
      `Probe 2 supportsInterface(${ERC165_INVALID_ID}) == false: ${invalidIdRejected ? "PASS" : `FAIL (${p2.errorMessage ?? p2.data})`}`
    );
    details.push(
      `Probe 3 supportsInterface(${WILL_PAY_SELECTOR}) == true: ${isponsorSupported ? "PASS" : `FAIL (${p3.errorMessage ?? p3.data})`}`
    );

    return {
      hasCode,
      erc165Supported,
      invalidIdRejected,
      isponsorSupported,
      compliant,
      details,
    };
  }

  async simulateWillPay(
    payer: Address,
    ctx: PaymentContextStruct,
    blockTag: bigint | "latest" = "latest"
  ): Promise<{
    call: CallResult;
    canonicalTrue: boolean;
    canonicalFalse: boolean;
    estimatedGas?: bigint;
  }> {
    const calldata = encodeWillPayCalldata(ctx);
    const call = await this.call(
      {
        from: ctx.sender,
        to: payer,
        data: calldata,
      },
      blockTag
    );

    let estimatedGas: bigint | undefined;
    if (call.ok) {
      try {
        estimatedGas = await this.estimateGas({
          from: ctx.sender,
          to: payer,
          data: calldata,
        });
      } catch {
        // Optional gas estimation
      }
    }

    return {
      call,
      canonicalTrue: call.ok && isCanonicalTrue(call.data),
      canonicalFalse: call.ok && isCanonicalFalse(call.data),
      estimatedGas,
    };
  }

  async tryReadSponsorQuota(
    sponsor: Address,
    account: Address,
    blockTag: bigint | "latest" = "latest"
  ): Promise<{ method: string; value: bigint } | null> {
    for (const fn of ["remainingBudgetWei", "allowanceOf", "quotaOf"] as const) {
      const res = await this.call(
        {
          to: sponsor,
          data: encodeFunctionData({
            abi: SPONSOR_VIEW_ABI,
            functionName: fn,
            args: [account],
          }),
        },
        blockTag
      );
      if (res.ok && res.data && res.data.length === 66) {
        return { method: fn, value: hexToBigInt(res.data) };
      }
    }
    return null;
  }

  async tryCheckChallengePayment(
    sponsor: Address,
    ctx: PaymentContextStruct,
    blockTag: bigint | "latest" = "latest"
  ): Promise<ChallengePolicyPreview | null> {
    const res = await this.call(
      {
        from: ctx.sender,
        to: sponsor,
        data: encodeFunctionData({
          abi: CHECK_PAYMENT_ABI,
          functionName: "checkPayment",
          args: [ctx],
        }),
      },
      blockTag
    );
    if (!res.ok || !res.data || res.data.length < 194) return null;
    try {
      const [decisionRaw, reserveWei, remainingWei] = decodeFunctionResult({
        abi: CHECK_PAYMENT_ABI,
        functionName: "checkPayment",
        data: res.data,
      }) as readonly [number, bigint, bigint];
      const decisionCode = Number(decisionRaw);
      const decisionName = CHALLENGE_DECISION_NAMES[decisionCode] ?? `Unknown(${decisionCode})`;
      return {
        decisionCode,
        decisionName,
        approved: decisionCode === 0,
        reserveWei,
        remainingWei,
      };
    } catch {
      return null;
    }
  }

  async tryReadMaxGasLimitPerTx(
    sponsor: Address,
    blockTag: bigint | "latest" = "latest"
  ): Promise<bigint | null> {
    const res = await this.call(
      {
        to: sponsor,
        data: encodeFunctionData({ abi: SPONSOR_VIEW_ABI, functionName: "maxGasLimitPerTx" }),
      },
      blockTag
    );
    if (res.ok && res.data && res.data.length === 66) {
      return hexToBigInt(res.data);
    }
    return null;
  }

  async tryReadSponsorRegistry(
    sponsor: Address,
    blockTag: bigint | "latest" = "latest"
  ): Promise<Address | null> {
    const res = await this.call(
      {
        to: sponsor,
        data: encodeFunctionData({ abi: SPONSOR_VIEW_ABI, functionName: "registry" }),
      },
      blockTag
    );
    if (res.ok && res.data && res.data.length === 66) {
      return decodeFunctionResult({
        abi: SPONSOR_VIEW_ABI,
        functionName: "registry",
        data: res.data,
      }) as Address;
    }
    return null;
  }
}
