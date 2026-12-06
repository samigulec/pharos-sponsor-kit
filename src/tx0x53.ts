import {
  concatHex,
  encodeFunctionData,
  fromRlp,
  getAddress,
  hexToBigInt,
  hexToBytes,
  isAddress,
  keccak256,
  padHex,
  recoverAddress,
  size,
  toHex,
  toRlp,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";

/** EIP-2718 transaction type byte for Pharos native sponsored transactions. */
export const SPONSORED_TX_TYPE: Hex = "0x53";
/** Domain-separation magic byte appended after TX_TYPE for EOA payer signing digests. */
export const PAYER_AUTHORIZATION_MAGIC: Hex = "0x00";
/** Function selector & ERC-165 interface ID for ISponsor.willPay(PaymentContext). */
export const WILL_PAY_SELECTOR: Hex = "0x1e0cf379";
export const ERC165_INTERFACE_ID: Hex = "0x01ffc9a7";
export const ERC165_INVALID_ID: Hex = "0xffffffff";

export const UINT64_MAX = (1n << 64n) - 1n;
export const UINT256_MAX = (1n << 256n) - 1n;
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N >> 1n;
export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

export interface AccessListEntry {
  address: Address;
  storageKeys: Hex[];
}

export interface SponsoredTxUnsigned {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** Target contract/EOA address, or null/undefined for contract creation. */
  to: Address | null;
  value: bigint;
  data: Hex;
  accessList?: AccessListEntry[];
  /** Non-zero 20-byte payer (EOA or contract implementing ISponsor). */
  payer: Address;
  /** 65-byte r||s||y_parity for EOA payer, or arbitrary contract auth data. */
  payerData: Hex;
}

export interface SponsoredTxSigned extends SponsoredTxUnsigned {
  yParity: 0 | 1;
  r: bigint;
  s: bigint;
}

export interface PaymentContextStruct {
  chainId: bigint;
  sender: Address;
  nonce: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  calls: Array<{
    to: Address;
    value: bigint;
    data: Hex;
  }>;
  payerData: Hex;
}

export const WILL_PAY_ABI = [
  {
    type: "function",
    name: "willPay",
    stateMutability: "nonpayable",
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
    outputs: [{ name: "willing", type: "bool" }],
  },
] as const;

/** Encode a non-negative integer as canonical minimal big-endian bytes (0 -> 0x). */
export function encodeScalar(value: bigint, max: bigint, fieldName: string): Hex {
  if (value < 0n || value > max) {
    throw new Error(`${fieldName} out of bounds: ${value.toString()} (max ${max.toString()})`);
  }
  if (value === 0n) return "0x";
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return `0x${hex}` as Hex;
}

/** Decode a canonical RLP scalar (rejects leading zero bytes). */
export function decodeScalar(hex: Hex, max: bigint, fieldName: string): bigint {
  if (hex === "0x") return 0n;
  const raw = hex.slice(2);
  if (raw.length % 2 !== 0) {
    throw new Error(`${fieldName} has odd-length hex`);
  }
  if (raw.startsWith("00")) {
    throw new Error(`${fieldName} has non-canonical leading zero byte`);
  }
  const val = hexToBigInt(hex);
  if (val > max) {
    throw new Error(`${fieldName} exceeds maximum allowed value`);
  }
  return val;
}

export function validateAddress20(addr: string, fieldName: string, allowZero = false): Address {
  if (!isAddress(addr)) {
    throw new Error(`${fieldName} is not a valid 20-byte address: ${addr}`);
  }
  const normalized = getAddress(addr);
  if (!allowZero && normalized === ZERO_ADDRESS) {
    throw new Error(`${fieldName} must not be the zero address`);
  }
  return normalized;
}

export function validateEcdsaSignature(yParity: number, r: bigint, s: bigint, label = "signature"): void {
  if (yParity !== 0 && yParity !== 1) {
    throw new Error(`${label}: yParity must be 0 or 1, got ${yParity}`);
  }
  if (r <= 0n || r >= SECP256K1_N) {
    throw new Error(`${label}: r out of secp256k1 range`);
  }
  if (s <= 0n || s > SECP256K1_HALF_N) {
    throw new Error(`${label}: s must be non-zero and satisfy EIP-2 low-s (s <= n/2)`);
  }
}

export function validateUnsignedFields(tx: SponsoredTxUnsigned): void {
  encodeScalar(tx.chainId, UINT64_MAX, "chainId");
  encodeScalar(tx.nonce, UINT64_MAX, "nonce");
  encodeScalar(tx.maxPriorityFeePerGas, UINT64_MAX, "maxPriorityFeePerGas");
  encodeScalar(tx.maxFeePerGas, UINT64_MAX, "maxFeePerGas");
  encodeScalar(tx.gasLimit, UINT64_MAX, "gasLimit");
  encodeScalar(tx.value, UINT256_MAX, "value");

  if (tx.maxFeePerGas < tx.maxPriorityFeePerGas) {
    throw new Error(
      `maxFeePerGas (${tx.maxFeePerGas}) must be >= maxPriorityFeePerGas (${tx.maxPriorityFeePerGas})`
    );
  }
  if (tx.to !== null) {
    validateAddress20(tx.to, "to", true);
  }
  validateAddress20(tx.payer, "payer", false);
}

function encodeAccessList(list?: AccessListEntry[]): Array<[Hex, Hex[]]> {
  if (!list || list.length === 0) return [];
  return list.map((entry) => [
    validateAddress20(entry.address, "accessList.address", true).toLowerCase() as Hex,
    entry.storageKeys.map((k) => {
      if (size(k) !== 32) {
        throw new Error(`accessList storage key must be 32 bytes: ${k}`);
      }
      return k.toLowerCase() as Hex;
    }),
  ]);
}

function decodeAccessList(raw: unknown): AccessListEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error("accessList must be an RLP list");
  }
  return raw.map((item) => {
    if (!Array.isArray(item) || item.length !== 2) {
      throw new Error("invalid accessList entry");
    }
    const [addrHex, keysRaw] = item as [Hex, unknown];
    if (typeof addrHex !== "string" || size(addrHex) !== 20 || !Array.isArray(keysRaw)) {
      throw new Error("malformed accessList entry");
    }
    const storageKeys = keysRaw.map((k) => {
      if (typeof k !== "string" || size(k as Hex) !== 32) {
        throw new Error("malformed accessList storage key");
      }
      return k as Hex;
    });
    return {
      address: getAddress(addrHex),
      storageKeys,
    };
  });
}

/**
 * Compute sender signing digest per Pharos 0x53 EIP:
 * keccak256(0x53 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value, data, accessList, payer, payerData]))
 */
export function computeSenderDigest(tx: SponsoredTxUnsigned): Hex {
  validateUnsignedFields(tx);
  const payload = toRlp([
    encodeScalar(tx.chainId, UINT64_MAX, "chainId"),
    encodeScalar(tx.nonce, UINT64_MAX, "nonce"),
    encodeScalar(tx.maxPriorityFeePerGas, UINT64_MAX, "maxPriorityFeePerGas"),
    encodeScalar(tx.maxFeePerGas, UINT64_MAX, "maxFeePerGas"),
    encodeScalar(tx.gasLimit, UINT64_MAX, "gasLimit"),
    tx.to ? (tx.to.toLowerCase() as Hex) : "0x",
    encodeScalar(tx.value, UINT256_MAX, "value"),
    tx.data,
    encodeAccessList(tx.accessList),
    tx.payer.toLowerCase() as Hex,
    tx.payerData,
  ]);
  return keccak256(concatHex([SPONSORED_TX_TYPE, payload]));
}

/**
 * Compute EOA payer signing digest per Pharos 0x53 EIP:
 * keccak256(0x53 || 0x00 || rlp([chainId, sender, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit]))
 */
export function computeEoaPayerDigest(params: {
  chainId: bigint;
  sender: Address;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
}): Hex {
  const sender = validateAddress20(params.sender, "sender", true);
  const payload = toRlp([
    encodeScalar(params.chainId, UINT64_MAX, "chainId"),
    sender.toLowerCase() as Hex,
    encodeScalar(params.nonce, UINT64_MAX, "nonce"),
    encodeScalar(params.maxPriorityFeePerGas, UINT64_MAX, "maxPriorityFeePerGas"),
    encodeScalar(params.maxFeePerGas, UINT64_MAX, "maxFeePerGas"),
    encodeScalar(params.gasLimit, UINT64_MAX, "gasLimit"),
  ]);
  return keccak256(concatHex([SPONSORED_TX_TYPE, PAYER_AUTHORIZATION_MAGIC, payload]));
}

/** Sign an EOA payer authorization and return the 65-byte payer_data (r || s || y_parity). */
export async function signEoaPayerAuthorization(
  params: {
    chainId: bigint;
    sender: Address;
    nonce: bigint;
    maxPriorityFeePerGas: bigint;
    maxFeePerGas: bigint;
    gasLimit: bigint;
  },
  payerPrivateKey: Hex
): Promise<{ payer: Address; payerDigest: Hex; payerData: Hex }> {
  const payer = privateKeyToAccount(payerPrivateKey).address;
  const payerDigest = computeEoaPayerDigest(params);
  const sig = await sign({ hash: payerDigest, privateKey: payerPrivateKey });
  const rBig = hexToBigInt(sig.r);
  const sBig = hexToBigInt(sig.s);
  const yParity = sig.yParity as 0 | 1;
  validateEcdsaSignature(yParity, rBig, sBig, "payer_signature");

  const rHex = padHex(sig.r, { size: 32 });
  const sHex = padHex(sig.s, { size: 32 });
  const yHex = (yParity === 0 ? "0x00" : "0x01") as Hex;
  const payerData = concatHex([rHex, sHex, yHex]);
  return { payer, payerDigest, payerData };
}

/** Serialize a signed 14-field 0x53 transaction envelope. */
export function serializeSponsoredTx(tx: SponsoredTxSigned): Hex {
  validateUnsignedFields(tx);
  validateEcdsaSignature(tx.yParity, tx.r, tx.s, "sender_signature");

  const payload = toRlp([
    encodeScalar(tx.chainId, UINT64_MAX, "chainId"),
    encodeScalar(tx.nonce, UINT64_MAX, "nonce"),
    encodeScalar(tx.maxPriorityFeePerGas, UINT64_MAX, "maxPriorityFeePerGas"),
    encodeScalar(tx.maxFeePerGas, UINT64_MAX, "maxFeePerGas"),
    encodeScalar(tx.gasLimit, UINT64_MAX, "gasLimit"),
    tx.to ? (tx.to.toLowerCase() as Hex) : "0x",
    encodeScalar(tx.value, UINT256_MAX, "value"),
    tx.data,
    encodeAccessList(tx.accessList),
    tx.payer.toLowerCase() as Hex,
    tx.payerData,
    encodeScalar(BigInt(tx.yParity), 1n, "yParity"),
    encodeScalar(tx.r, UINT256_MAX, "r"),
    encodeScalar(tx.s, UINT256_MAX, "s"),
  ]);

  return concatHex([SPONSORED_TX_TYPE, payload]);
}

/** Sign an unsigned 0x53 transaction with the sender's private key. */
export async function signSponsoredTx(
  tx: SponsoredTxUnsigned,
  senderPrivateKey: Hex
): Promise<{
  sender: Address;
  senderDigest: Hex;
  signedTx: SponsoredTxSigned;
  rawTx: Hex;
  txHash: Hex;
}> {
  const sender = privateKeyToAccount(senderPrivateKey).address;
  const senderDigest = computeSenderDigest(tx);
  const sig = await sign({ hash: senderDigest, privateKey: senderPrivateKey });
  const r = hexToBigInt(sig.r);
  const s = hexToBigInt(sig.s);
  const yParity = sig.yParity as 0 | 1;
  validateEcdsaSignature(yParity, r, s, "sender_signature");

  const signedTx: SponsoredTxSigned = {
    ...tx,
    yParity,
    r,
    s,
  };
  const rawTx = serializeSponsoredTx(signedTx);
  const txHash = keccak256(rawTx);
  return { sender, senderDigest, signedTx, rawTx, txHash };
}

/** Decode and strictly validate a raw 0x53 EIP-2718 transaction envelope. */
export function decodeSponsoredTx(rawTx: Hex): SponsoredTxSigned {
  const bytes = hexToBytes(rawTx);
  if (bytes.length < 2 || bytes[0] !== 0x53) {
    throw new Error(`Invalid TX_TYPE prefix: expected 0x53, got 0x${(bytes[0] ?? 0).toString(16)}`);
  }
  const rlpBody = toHex(bytes.slice(1));
  const decoded = fromRlp(rlpBody, "hex");
  if (!Array.isArray(decoded) || decoded.length !== 14) {
    throw new Error(
      `Invalid 0x53 payload field count: expected 14, got ${Array.isArray(decoded) ? decoded.length : "non-list"}`
    );
  }

  const [
    chainIdHex,
    nonceHex,
    maxPriorityHex,
    maxFeeHex,
    gasLimitHex,
    toHexVal,
    valueHex,
    dataHex,
    accessListRaw,
    payerHex,
    payerDataHex,
    yParityHex,
    rHex,
    sHex,
  ] = decoded as [Hex, Hex, Hex, Hex, Hex, Hex, Hex, Hex, unknown, Hex, Hex, Hex, Hex, Hex];

  const chainId = decodeScalar(chainIdHex, UINT64_MAX, "chainId");
  const nonce = decodeScalar(nonceHex, UINT64_MAX, "nonce");
  const maxPriorityFeePerGas = decodeScalar(maxPriorityHex, UINT64_MAX, "maxPriorityFeePerGas");
  const maxFeePerGas = decodeScalar(maxFeeHex, UINT64_MAX, "maxFeePerGas");
  const gasLimit = decodeScalar(gasLimitHex, UINT64_MAX, "gasLimit");

  if (maxFeePerGas < maxPriorityFeePerGas) {
    throw new Error("maxFeePerGas < maxPriorityFeePerGas");
  }

  let to: Address | null = null;
  if (toHexVal !== "0x") {
    if (size(toHexVal) !== 20) {
      throw new Error(`to must be empty or 20 bytes, got ${size(toHexVal)}`);
    }
    to = getAddress(toHexVal);
  }

  const value = decodeScalar(valueHex, UINT256_MAX, "value");
  const accessList = decodeAccessList(accessListRaw);

  if (size(payerHex) !== 20) {
    throw new Error(`payer must be exactly 20 bytes, got ${size(payerHex)}`);
  }
  const payer = validateAddress20(payerHex, "payer", false);

  const yParityBig = decodeScalar(yParityHex, 1n, "yParity");
  const yParity = Number(yParityBig) as 0 | 1;
  const r = decodeScalar(rHex, UINT256_MAX, "r");
  const s = decodeScalar(sHex, UINT256_MAX, "s");
  validateEcdsaSignature(yParity, r, s, "sender_signature");

  return {
    chainId,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to,
    value,
    data: dataHex,
    accessList,
    payer,
    payerData: payerDataHex,
    yParity,
    r,
    s,
  };
}

/** Recover the sender address from a signed 0x53 transaction. */
export async function recoverSponsoredSender(tx: SponsoredTxSigned): Promise<Address> {
  validateEcdsaSignature(tx.yParity, tx.r, tx.s, "sender_signature");
  const digest = computeSenderDigest(tx);
  return recoverAddress({
    hash: digest,
    signature: {
      r: padHex(toHex(tx.r), { size: 32 }),
      s: padHex(toHex(tx.s), { size: 32 }),
      yParity: tx.yParity,
    },
  });
}

/**
 * Recover the EOA payer address from a 65-byte payer_data (r || s || y_parity)
 * and verify low-s ECDSA constraints.
 */
export async function recoverEoaPayer(tx: SponsoredTxUnsigned, sender: Address): Promise<Address> {
  const bytes = hexToBytes(tx.payerData);
  if (bytes.length !== 65) {
    throw new Error(`EOA payer_data must be exactly 65 bytes, got ${bytes.length}`);
  }
  const rBytes = bytes.slice(0, 32);
  const sBytes = bytes.slice(32, 64);
  const yParity = bytes[64];
  const r = hexToBigInt(toHex(rBytes));
  const s = hexToBigInt(toHex(sBytes));
  validateEcdsaSignature(yParity, r, s, "payer_signature");

  const digest = computeEoaPayerDigest({
    chainId: tx.chainId,
    sender,
    nonce: tx.nonce,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    maxFeePerGas: tx.maxFeePerGas,
    gasLimit: tx.gasLimit,
  });

  return recoverAddress({
    hash: digest,
    signature: {
      r: padHex(toHex(r), { size: 32 }),
      s: padHex(toHex(s), { size: 32 }),
      yParity: yParity as 0 | 1,
    },
  });
}

/**
 * Compute intrinsic gas for a 0x53 transaction, including payer_data at standard
 * EVM calldata byte rates (4 gas / zero byte, 16 gas / non-zero byte).
 */
export function estimateSponsoredIntrinsicGas(tx: Pick<SponsoredTxUnsigned, "to" | "data" | "payerData" | "accessList">): bigint {
  let gas = tx.to === null ? 53_000n : 21_000n;

  const countCalldataGas = (hex: Hex): bigint => {
    const bytes = hexToBytes(hex);
    let cost = 0n;
    for (const b of bytes) {
      cost += b === 0 ? 4n : 16n;
    }
    return cost;
  };

  gas += countCalldataGas(tx.data);
  gas += countCalldataGas(tx.payerData);

  if (tx.accessList) {
    for (const entry of tx.accessList) {
      gas += 2_400n;
      gas += BigInt(entry.storageKeys.length) * 1_900n;
    }
  }
  return gas;
}

/** Construct the 8-field PaymentContext struct derived by the Pharos protocol client. */
export function buildPaymentContext(tx: SponsoredTxUnsigned, sender: Address): PaymentContextStruct {
  return {
    chainId: tx.chainId,
    sender: getAddress(sender),
    nonce: tx.nonce,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    calls: [
      {
        to: tx.to ? getAddress(tx.to) : ZERO_ADDRESS,
        value: tx.value,
        data: tx.data,
      },
    ],
    payerData: tx.payerData,
  };
}

/** ABI-encode willPay(PaymentContext) calldata (selector 0x1e0cf379). */
export function encodeWillPayCalldata(ctx: PaymentContextStruct): Hex {
  return encodeFunctionData({
    abi: WILL_PAY_ABI,
    functionName: "willPay",
    args: [ctx],
  });
}
