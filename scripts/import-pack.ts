#!/usr/bin/env tsx
/**
 * Safe Wallet Pack Importer (`npm run import:pack -- /path/to/cohort_29.json|txt|csv|env`)
 * Reads a Pharos A/B/C wallet pack file locally, updates `.env` (which is gitignored),
 * and prints ONLY derived public addresses — NEVER echoing private keys to stdout.
 */
import fs from "node:fs";
import path from "node:path";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

function normalizeKey(raw: string): Hex {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, "");
  const hex = cleaned.startsWith("0x") ? cleaned : `0x${cleaned}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Invalid 32-byte hex private key format.");
  }
  return hex as Hex;
}

function extractFromJson(obj: Record<string, unknown>): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (node: unknown, hint = "") => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${hint}_${i}`));
      return;
    }
    const rec = node as Record<string, unknown>;
    const labelStr = String(rec.role ?? rec.name ?? rec.account ?? rec.label ?? hint).toLowerCase();
    const pkVal = rec.privateKey ?? rec.private_key ?? rec.privKey ?? rec.key;
    if (typeof pkVal === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(pkVal.trim())) {
      if (labelStr.includes("account_a") || labelStr === "a" || labelStr.endsWith("_a") || labelStr.includes("account a")) {
        found.ACCOUNT_A_PRIVATE_KEY = normalizeKey(pkVal);
      } else if (labelStr.includes("account_b") || labelStr === "b" || labelStr.endsWith("_b") || labelStr.includes("account b")) {
        found.ACCOUNT_B_PRIVATE_KEY = normalizeKey(pkVal);
      } else if (labelStr.includes("account_c") || labelStr === "c" || labelStr.endsWith("_c") || labelStr.includes("account c")) {
        found.ACCOUNT_C_PRIVATE_KEY = normalizeKey(pkVal);
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      const kl = k.toLowerCase();
      if (typeof v === "string") {
        if (/^(0x)?[0-9a-fA-F]{64}$/.test(v.trim())) {
          if (kl.includes("account_a") || kl === "a" || kl === "keya" || kl === "privatekeya") {
            found.ACCOUNT_A_PRIVATE_KEY = normalizeKey(v);
          } else if (kl.includes("account_b") || kl === "b" || kl === "keyb" || kl === "privatekeyb") {
            found.ACCOUNT_B_PRIVATE_KEY = normalizeKey(v);
          } else if (kl.includes("account_c") || kl === "c" || kl === "keyc" || kl === "privatekeyc") {
            found.ACCOUNT_C_PRIVATE_KEY = normalizeKey(v);
          }
        } else if (/^0x[0-9a-fA-F]{40}$/.test(v.trim())) {
          if (kl.includes("reference") || kl.includes("target") || kl.includes("app")) {
            found.REFERENCE_APP_ADDRESS = v.trim();
          } else if (kl.includes("micro")) {
            found.MICRO_POOL_SPONSOR_ADDRESS = v.trim();
          } else if (kl.includes("core") || kl.includes("targeted")) {
            found.CORE_SPONSOR_ADDRESS = v.trim();
          }
        }
      } else {
        walk(v, k);
      }
    }
  };
  walk(obj);
  return found;
}

function extractFromText(content: string): Record<string, string> {
  const found: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  const keysInOrder: Hex[] = [];

  for (const line of lines) {
    const pkMatch = line.match(/\b(0x)?([0-9a-fA-F]{64})\b/);
    if (pkMatch) {
      const key = normalizeKey(pkMatch[0]);
      keysInOrder.push(key);
      const lower = line.toLowerCase();
      if (lower.includes("account a") || lower.includes("account_a") || /\ba\b/.test(lower)) {
        found.ACCOUNT_A_PRIVATE_KEY ??= key;
      } else if (lower.includes("account b") || lower.includes("account_b") || /\bb\b/.test(lower)) {
        found.ACCOUNT_B_PRIVATE_KEY ??= key;
      } else if (lower.includes("account c") || lower.includes("account_c") || /\bc\b/.test(lower)) {
        found.ACCOUNT_C_PRIVATE_KEY ??= key;
      }
    }
  }

  // Fallback: if 3 unlabeled private keys appear in A, B, C order
  if (!found.ACCOUNT_A_PRIVATE_KEY && !found.ACCOUNT_B_PRIVATE_KEY && !found.ACCOUNT_C_PRIVATE_KEY && keysInOrder.length >= 3) {
    found.ACCOUNT_A_PRIVATE_KEY = keysInOrder[0];
    found.ACCOUNT_B_PRIVATE_KEY = keysInOrder[1];
    found.ACCOUNT_C_PRIVATE_KEY = keysInOrder[2];
  }
  return found;
}

function upsertEnvFile(envPath: string, updates: Record<string, string>): void {
  const examplePath = path.resolve(process.cwd(), ".env.example");
  let content = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, "utf8")
    : fs.existsSync(examplePath)
      ? fs.readFileSync(examplePath, "utf8")
      : "";

  for (const [key, val] of Object.entries(updates)) {
    const regex = new RegExp(`^${key}=.*$`, "m");
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${val}`);
    } else {
      content = content.trimEnd() + `\n${key}=${val}\n`;
    }
  }
  fs.writeFileSync(envPath, content, { encoding: "utf8", mode: 0o600 });
}

function main(): void {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error("Usage: npm run import:pack -- /path/to/cohort_pack.(json|txt|csv|env)");
    process.exit(1);
  }
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    console.error(`File not found: ${resolved}`);
    process.exit(1);
  }

  const raw = fs.readFileSync(resolved, "utf8");
  let extracted: Record<string, string> = {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    extracted = extractFromJson(parsed);
  } catch {
    extracted = extractFromText(raw);
  }

  if (Object.keys(extracted).length === 0) {
    console.error("Could not locate A/B/C private keys in the provided file.");
    process.exit(1);
  }

  const envPath = path.resolve(process.cwd(), ".env");
  upsertEnvFile(envPath, extracted);

  console.log(`Updated local gitignored .env (${envPath}) safely. Derived public addresses:`);
  for (const label of ["ACCOUNT_A_PRIVATE_KEY", "ACCOUNT_B_PRIVATE_KEY", "ACCOUNT_C_PRIVATE_KEY"] as const) {
    if (extracted[label]) {
      const addr = privateKeyToAccount(extracted[label] as Hex).address;
      console.log(`  ${label.replace("_PRIVATE_KEY", "")}: ${addr}`);
    }
  }
  for (const field of ["CORE_SPONSOR_ADDRESS", "REFERENCE_APP_ADDRESS", "MICRO_POOL_SPONSOR_ADDRESS"]) {
    if (extracted[field]) {
      console.log(`  ${field}: ${extracted[field]}`);
    }
  }
  console.log("\nNext step (zero-cost read-only check): npm run doctor");
}

main();
