import { formatEther, getAddress, type Address, type Hex } from "viem";
import type { Erc165ProbeResult, PharosRpcClientLike, VaultState } from "./rpc.js";
import {
  WILL_PAY_SELECTOR,
  ZERO_ADDRESS,
  buildPaymentContext,
} from "./tx0x53.js";

/** EIP-1967 implementation storage slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1) */
export const EIP1967_IMPL_SLOT: Hex =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export interface SponsorAuditCheck {
  code: string;
  status: "PASS" | "WARN" | "FAIL";
  message: string;
}

export interface SponsorContractAudit {
  sponsor: Address;
  kind: "EOA" | "CONTRACT";
  isEip1967Proxy: boolean;
  implementationAddress: Address | null;
  codeSizeBytes: number;
  hasWillPaySelector: boolean;
  erc165: Erc165ProbeResult;
  willPayProbe: {
    executed: boolean;
    canonicalBoolReturn: boolean;
    returnedValue: boolean | null;
    rawData?: Hex;
    error?: string;
  };
  vault: VaultState;
  checks: SponsorAuditCheck[];
  depositReady: boolean;
  sponsorshipReady: boolean;
}

/** Check whether compiled EVM bytecode contains PUSH4 <selector> (63<8 hex>). */
export function bytecodeHasSelector(bytecodeHex: Hex, selectorHex: Hex): boolean {
  const cleanCode = bytecodeHex.toLowerCase().replace(/^0x/, "");
  const cleanSel = selectorHex.toLowerCase().replace(/^0x/, "");
  if (cleanSel.length !== 8) return false;
  return cleanCode.includes(`63${cleanSel}`);
}

/**
 * Audit a Pharos 0x53 sponsor contract (or EOA payer) for:
 * - EIP-1967 proxy resolution
 * - Presence of `willPay(PaymentContext)` selector (0x1e0cf379)
 * - Exact 3-probe ERC-165 compliance required by SponsorRegistry.lock()/lockFor()
 * - Canonical 32-byte boolean return from `willPay(PaymentContext)` on a dry-run probe
 * - SponsorRegistry vault funding & pending withdrawal status
 */
export async function auditSponsorContract(
  rpc: PharosRpcClientLike,
  sponsor: Address,
  options: { registryAddress: Address; chainId: bigint }
): Promise<SponsorContractAudit> {
  const checks: SponsorAuditCheck[] = [];
  const normalizedSponsor = getAddress(sponsor);

  const [code, vault, erc165] = await Promise.all([
    rpc.getCode(normalizedSponsor, "latest"),
    rpc.getVaultState(options.registryAddress, normalizedSponsor, "latest"),
    rpc.probeErc165Sponsor(normalizedSponsor, "latest"),
  ]);

  const isContract = code !== "0x" && code.length > 2;
  const codeSizeBytes = isContract ? (code.length - 2) / 2 : 0;

  if (!isContract) {
    checks.push({
      code: "EOA_PAYER",
      status: "PASS",
      message: "Empty-code EOA payer: uses 65-byte ECDSA payer_data and is exempt from ERC-165 probes.",
    });
    const vaultOk = !vault.registryPaused && vault.withdrawPendingAmount === 0n && vault.lockedBalance > 0n;
    checks.push({
      code: vaultOk ? "VAULT_READY" : "VAULT_NOT_READY",
      status: vaultOk ? "PASS" : "FAIL",
      message: vaultOk
        ? `Vault funded (${formatEther(vault.lockedBalance)} PHRS locked, 0 pending withdrawals).`
        : `Vault not ready (locked=${formatEther(vault.lockedBalance)} PHRS, pendingWithdraw=${formatEther(vault.withdrawPendingAmount)} PHRS, paused=${vault.registryPaused}).`,
    });
    return {
      sponsor: normalizedSponsor,
      kind: "EOA",
      isEip1967Proxy: false,
      implementationAddress: null,
      codeSizeBytes: 0,
      hasWillPaySelector: false,
      erc165,
      willPayProbe: { executed: false, canonicalBoolReturn: false, returnedValue: null },
      vault,
      checks,
      depositReady: !vault.registryPaused,
      sponsorshipReady: vaultOk,
    };
  }

  // Resolve EIP-1967 proxy implementation if present
  let implementationAddress: Address | null = null;
  let inspectedCode: Hex = code;
  if ("getStorageAt" in rpc && typeof (rpc as { getStorageAt?: unknown }).getStorageAt === "function") {
    const slotVal = await (
      rpc as PharosRpcClientLike & { getStorageAt(addr: Address, slot: Hex): Promise<Hex> }
    ).getStorageAt(normalizedSponsor, EIP1967_IMPL_SLOT);
    if (slotVal && slotVal.length === 66) {
      const candidate = `0x${slotVal.slice(26)}` as Address;
      if (candidate.toLowerCase() !== ZERO_ADDRESS) {
        implementationAddress = getAddress(candidate);
        inspectedCode = await rpc.getCode(implementationAddress, "latest");
      }
    }
  }

  const isEip1967Proxy = implementationAddress !== null;
  const hasWillPaySelector = bytecodeHasSelector(inspectedCode, WILL_PAY_SELECTOR);

  if (isEip1967Proxy) {
    checks.push({
      code: "EIP1967_PROXY_DETECTED",
      status: "PASS",
      message: `EIP-1967 proxy detected; implementation at ${implementationAddress} (${(inspectedCode.length - 2) / 2} bytes).`,
    });
  }

  checks.push({
    code: hasWillPaySelector ? "WILL_PAY_SELECTOR_PRESENT" : "WILL_PAY_SELECTOR_MISSING",
    status: hasWillPaySelector ? "PASS" : "FAIL",
    message: hasWillPaySelector
      ? `Bytecode exposes ISponsor.willPay(PaymentContext) selector (${WILL_PAY_SELECTOR}).`
      : `Bytecode does NOT contain ISponsor.willPay(PaymentContext) selector (${WILL_PAY_SELECTOR}).`,
  });

  checks.push({
    code: erc165.compliant ? "ERC165_COMPLIANT" : "ERC165_NON_COMPLIANT",
    status: erc165.compliant ? "PASS" : "WARN",
    message: erc165.compliant
      ? "Passes all 3 SponsorRegistry ERC-165 probes within 30,000 gas (lock/lockFor deposit-ready)."
      : `Fails ERC-165 deposit probes (${erc165.details.join("; ")}). Legacy pre-funded sponsors may still execute willPay, but new top-ups require ERC-165 under the EIP.`,
  });

  // Dry-run willPay with a harmless zero-value context to verify canonical 32-byte ABI boolean return
  const dummySender: Address = "0x000000000000000000000000000000000000dEaD";
  const dummyCtx = buildPaymentContext(
    {
      chainId: options.chainId,
      nonce: 0n,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 1_000_000_000n,
      gasLimit: 120_000n,
      to: normalizedSponsor,
      value: 0n,
      data: "0x06040618",
      accessList: [],
      payer: normalizedSponsor,
      payerData: "0x",
    },
    dummySender
  );

  const sim = await rpc.simulateWillPay(normalizedSponsor, dummyCtx, "latest");
  const canonicalBoolReturn = sim.canonicalTrue || sim.canonicalFalse;
  const willPayProbe = {
    executed: true,
    canonicalBoolReturn,
    returnedValue: sim.canonicalTrue ? true : sim.canonicalFalse ? false : null,
    rawData: sim.call.data,
    error: sim.call.errorMessage,
  };

  if (canonicalBoolReturn) {
    checks.push({
      code: "WILL_PAY_CANONICAL_BOOL",
      status: "PASS",
      message: `willPay(PaymentContext) dry-run returned canonical 32-byte bool (${String(willPayProbe.returnedValue)}).`,
    });
  } else {
    checks.push({
      code: "WILL_PAY_NON_CANONICAL",
      status: "WARN",
      message: `willPay(PaymentContext) dry-run did not return canonical bool (reverted or malformed: ${sim.call.errorMessage ?? sim.call.data ?? "0x"}).`,
    });
  }

  const vaultOk = !vault.registryPaused && vault.withdrawPendingAmount === 0n && vault.lockedBalance > 0n;
  checks.push({
    code: vaultOk ? "VAULT_READY" : "VAULT_NOT_READY",
    status: vaultOk ? "PASS" : "FAIL",
    message: vaultOk
      ? `SponsorRegistry vault has ${formatEther(vault.lockedBalance)} PHRS locked and 0 pending withdrawals.`
      : `SponsorRegistry vault issue: locked=${formatEther(vault.lockedBalance)} PHRS, pendingWithdraw=${formatEther(vault.withdrawPendingAmount)} PHRS, paused=${vault.registryPaused}.`,
  });

  return {
    sponsor: normalizedSponsor,
    kind: "CONTRACT",
    isEip1967Proxy,
    implementationAddress,
    codeSizeBytes,
    hasWillPaySelector,
    erc165,
    willPayProbe,
    vault,
    checks,
    depositReady: !vault.registryPaused && erc165.compliant,
    sponsorshipReady: hasWillPaySelector && vaultOk,
  };
}
