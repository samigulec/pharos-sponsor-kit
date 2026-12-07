import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { hexToBytes, type Hex } from "viem";
import { ERC165_INTERFACE_ID, WILL_PAY_SELECTOR } from "../src/tx0x53.js";
import { bytecodeHasSelector } from "../src/sponsorVerify.js";

interface ContractArtifact {
  contractName: string;
  abi: Array<{ type: string; name?: string }>;
  bytecode: Hex;
  deployedBytecode: Hex;
  methodIdentifiers: Record<string, string>;
}

/**
 * Walk EVM opcodes (skipping PUSH1..PUSH32 immediate data and trailing Solidity CBOR metadata)
 * and report whether a forbidden opcode (such as SELFDESTRUCT 0xff) is reachable.
 */
function runtimeContainsOpcode(deployedHex: Hex, targetOpcode: number): boolean {
  const raw = hexToBytes(deployedHex);
  if (raw.length < 2) return false;
  // Strip trailing Solidity CBOR metadata (last 2 bytes encode metadata length)
  const metaLen = (raw[raw.length - 2] << 8) | raw[raw.length - 1];
  const end = metaLen > 0 && metaLen + 2 < raw.length ? raw.length - metaLen - 2 : raw.length;

  let pc = 0;
  while (pc < end) {
    const op = raw[pc];
    if (op === targetOpcode) return true;
    if (op >= 0x60 && op <= 0x7f) {
      // PUSH1 (0x60) .. PUSH32 (0x7f)
      pc += 1 + (op - 0x5f);
    } else {
      pc += 1;
    }
  }
  return false;
}

describe("Compiled Solidity Contracts (GuardedPolicySponsor & ReferenceCounter)", () => {
  const buildDir = path.resolve(process.cwd(), "artifacts", "build");
  if (!fs.existsSync(path.join(buildDir, "GuardedPolicySponsor.json"))) {
    execSync("node scripts/compile-contracts.mjs", { stdio: "pipe" });
  }

  const readArtifact = (name: string): ContractArtifact =>
    JSON.parse(fs.readFileSync(path.join(buildDir, `${name}.json`), "utf8")) as ContractArtifact;

  it("compiles GuardedPolicySponsor with exact ISponsor (0x1e0cf379) & IERC165 (0x01ffc9a7) selectors and zero SELFDESTRUCT", () => {
    const sponsor = readArtifact("GuardedPolicySponsor");
    expect(sponsor.bytecode.length).toBeGreaterThan(200);
    expect(sponsor.deployedBytecode.length).toBeGreaterThan(200);

    const willPayEntry = Object.entries(sponsor.methodIdentifiers).find(([sig]) =>
      sig.startsWith("willPay(")
    );
    expect(willPayEntry).toBeDefined();
    expect(`0x${willPayEntry![1]}`).toBe(WILL_PAY_SELECTOR);
    expect(`0x${sponsor.methodIdentifiers["supportsInterface(bytes4)"]}`).toBe(ERC165_INTERFACE_ID);

    expect(bytecodeHasSelector(sponsor.deployedBytecode, WILL_PAY_SELECTOR)).toBe(true);
    expect(bytecodeHasSelector(sponsor.deployedBytecode, ERC165_INTERFACE_ID)).toBe(true);

    // Pharos 0x53 EIP forbids SELFDESTRUCT (0xff) in authorization frames
    expect(runtimeContainsOpcode(sponsor.deployedBytecode, 0xff)).toBe(false);
  });

  it("compiles ReferenceCounter with submit(uint256) and unapprovedAction(uint256)", () => {
    const counter = readArtifact("ReferenceCounter");
    expect(counter.bytecode.length).toBeGreaterThan(100);
    expect(counter.methodIdentifiers["submit(uint256)"]).toBeDefined();
    expect(counter.methodIdentifiers["unapprovedAction(uint256)"]).toBeDefined();
  });
});
