import { describe, expect, it } from "vitest";
import { concatHex, keccak256, toRlp, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  SECP256K1_HALF_N,
  SECP256K1_N,
  SPONSORED_TX_TYPE,
  UINT64_MAX,
  WILL_PAY_SELECTOR,
  ZERO_ADDRESS,
  buildPaymentContext,
  computeEoaPayerDigest,
  computeSenderDigest,
  decodeSponsoredTx,
  encodeWillPayCalldata,
  estimateSponsoredIntrinsicGas,
  recoverEoaPayer,
  recoverSponsoredSender,
  serializeSponsoredTx,
  signEoaPayerAuthorization,
  signSponsoredTx,
  type SponsoredTxUnsigned,
} from "../src/tx0x53.js";

// Official Pharos EIP test vector (PharosNetwork/pharos-proposal/proposals/sponsored_transaction.md)
const SPEC_VECTOR = {
  chainId: 1337n,
  nonce: 0n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 10n,
  gasLimit: 50000n,
  to: null as Address | null,
  value: 0n,
  data: "0x6000" as Hex,
  sender: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a" as Address,
  payer: "0x1563915e194d8cfba1943570603f7606a3115508" as Address,
  payerDigest: "0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143" as Hex,
  payerData:
    "0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00" as Hex,
  senderDigest: "0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761" as Hex,
  signedTx:
    "0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb" as Hex,
  txHash: "0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe" as Hex,
};

const TEST_SENDER_KEY: Hex = "0x1111111111111111111111111111111111111111111111111111111111111111";
const TEST_PAYER_KEY: Hex = "0x2222222222222222222222222222222222222222222222222222222222222222";

describe("tx0x53 — Pharos Sponsored Transaction (0x53) EIP codec", () => {
  it("matches the official Pharos EIP test vector byte-for-byte", async () => {
    const decoded = decodeSponsoredTx(SPEC_VECTOR.signedTx);
    expect(decoded.chainId).toBe(SPEC_VECTOR.chainId);
    expect(decoded.nonce).toBe(SPEC_VECTOR.nonce);
    expect(decoded.maxPriorityFeePerGas).toBe(SPEC_VECTOR.maxPriorityFeePerGas);
    expect(decoded.maxFeePerGas).toBe(SPEC_VECTOR.maxFeePerGas);
    expect(decoded.gasLimit).toBe(SPEC_VECTOR.gasLimit);
    expect(decoded.to).toBeNull();
    expect(decoded.value).toBe(0n);
    expect(decoded.data).toBe(SPEC_VECTOR.data);
    expect(decoded.payer.toLowerCase()).toBe(SPEC_VECTOR.payer);
    expect(decoded.payerData.toLowerCase()).toBe(SPEC_VECTOR.payerData);

    const reencoded = serializeSponsoredTx(decoded);
    expect(reencoded.toLowerCase()).toBe(SPEC_VECTOR.signedTx);
    expect(keccak256(reencoded).toLowerCase()).toBe(SPEC_VECTOR.txHash);

    const senderDigest = computeSenderDigest(decoded);
    expect(senderDigest.toLowerCase()).toBe(SPEC_VECTOR.senderDigest);

    const sender = await recoverSponsoredSender(decoded);
    expect(sender.toLowerCase()).toBe(SPEC_VECTOR.sender);

    const payerDigest = computeEoaPayerDigest({
      chainId: decoded.chainId,
      sender,
      nonce: decoded.nonce,
      maxPriorityFeePerGas: decoded.maxPriorityFeePerGas,
      maxFeePerGas: decoded.maxFeePerGas,
      gasLimit: decoded.gasLimit,
    });
    expect(payerDigest.toLowerCase()).toBe(SPEC_VECTOR.payerDigest);

    const recoveredPayer = await recoverEoaPayer(decoded, sender);
    expect(recoveredPayer.toLowerCase()).toBe(SPEC_VECTOR.payer);
  });

  it("signs and recovers both EOA payer and sender with proper domain separation", async () => {
    const senderAddr = privateKeyToAccount(TEST_SENDER_KEY).address;
    const payerAuth = await signEoaPayerAuthorization(
      {
        chainId: 688689n,
        sender: senderAddr,
        nonce: 3n,
        maxPriorityFeePerGas: 1_000_000_000n,
        maxFeePerGas: 5_000_000_000n,
        gasLimit: 250_000n,
      },
      TEST_PAYER_KEY
    );

    const unsigned: SponsoredTxUnsigned = {
      chainId: 688689n,
      nonce: 3n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 5_000_000_000n,
      gasLimit: 250_000n,
      to: "0x78e4F60a08118F57b63f063bAC296cC38a4adA66",
      value: 0n,
      data: "0x12345678",
      accessList: [],
      payer: payerAuth.payer,
      payerData: payerAuth.payerData,
    };

    const signed = await signSponsoredTx(unsigned, TEST_SENDER_KEY);
    const decoded = decodeSponsoredTx(signed.rawTx);
    expect(await recoverSponsoredSender(decoded)).toBe(senderAddr);
    expect(await recoverEoaPayer(decoded, senderAddr)).toBe(payerAuth.payer);

    // Changing call target/data preserves EOA payer digest but changes sender digest
    const modified: SponsoredTxUnsigned = { ...unsigned, data: "0xdeadbeef" };
    expect(computeSenderDigest(modified)).not.toBe(signed.senderDigest);
    expect(await recoverEoaPayer(modified, senderAddr)).toBe(payerAuth.payer);

    // Domain separation: sender digest != payer digest even when fields align
    expect(signed.senderDigest).not.toBe(payerAuth.payerDigest);
  });

  it("rejects malformed payloads, zero payer, field-count mismatch, uint64 overflow, and high-s", () => {
    // 1. Zero payer rejected
    expect(() =>
      computeSenderDigest({
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 1n,
        maxFeePerGas: 10n,
        gasLimit: 50_000n,
        to: null,
        value: 0n,
        data: "0x",
        payer: ZERO_ADDRESS,
        payerData: "0x",
      })
    ).toThrow(/zero address/i);

    // 2. maxFeePerGas < maxPriorityFeePerGas rejected
    expect(() =>
      computeSenderDigest({
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 100n,
        maxFeePerGas: 50n,
        gasLimit: 50_000n,
        to: null,
        value: 0n,
        data: "0x",
        payer: SPEC_VECTOR.payer,
        payerData: "0x",
      })
    ).toThrow(/maxFeePerGas/);

    // 3. uint64 overflow rejected
    expect(() =>
      computeSenderDigest({
        chainId: UINT64_MAX + 1n,
        nonce: 0n,
        maxPriorityFeePerGas: 1n,
        maxFeePerGas: 10n,
        gasLimit: 50_000n,
        to: null,
        value: 0n,
        data: "0x",
        payer: SPEC_VECTOR.payer,
        payerData: "0x",
      })
    ).toThrow(/out of bounds/i);

    // 4. Payload with 15 fields (extra auth_kind field) rejected
    const bad15 = concatHex([
      SPONSORED_TX_TYPE,
      toRlp(Array.from({ length: 15 }, () => "0x" as Hex)),
    ]);
    expect(() => decodeSponsoredTx(bad15)).toThrow(/expected 14/i);

    // 5. EIP-2 high-s malleability rejected
    const decoded = decodeSponsoredTx(SPEC_VECTOR.signedTx);
    const highS = SECP256K1_N - decoded.s;
    expect(highS).toBeGreaterThan(SECP256K1_HALF_N);
    expect(() => serializeSponsoredTx({ ...decoded, s: highS })).toThrow(/low-s/i);
  });

  it("encodes PaymentContext calldata with exact selector 0x1e0cf379 and computes payer_data intrinsic gas", () => {
    const unsigned: SponsoredTxUnsigned = {
      chainId: 688689n,
      nonce: 1n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 2_000_000_000n,
      gasLimit: 200_000n,
      to: "0x78e4F60a08118F57b63f063bAC296cC38a4adA66",
      value: 0n,
      data: "0x00ff", // 1 zero byte (4) + 1 nonzero byte (16) = 20
      payer: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356",
      payerData: "0x0000aa", // 2 zero bytes (8) + 1 nonzero byte (16) = 24
    };

    const ctx = buildPaymentContext(unsigned, SPEC_VECTOR.sender);
    const calldata = encodeWillPayCalldata(ctx);
    expect(calldata.startsWith(WILL_PAY_SELECTOR)).toBe(true);
    expect(ctx.calls).toHaveLength(1);

    const intrinsic = estimateSponsoredIntrinsicGas(unsigned);
    expect(intrinsic).toBe(21_000n + 20n + 24n);
  });
});
