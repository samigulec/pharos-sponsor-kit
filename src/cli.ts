#!/usr/bin/env node
import { formatEther, keccak256, type Address, type Hex } from "viem";
import { loadConfig } from "./config.js";
import { PharosRpcClient } from "./rpc.js";
import {
  computeEoaPayerDigest,
  computeSenderDigest,
  decodeSponsoredTx,
  recoverEoaPayer,
  recoverSponsoredSender,
  serializeSponsoredTx,
} from "./tx0x53.js";
import { runPreflightGuard } from "./preflight.js";
import { auditTransactionFee, reconcileBlockSettlements } from "./auditor.js";
import { formatPoolMonitorMarkdown, inspectSponsorPool } from "./monitor.js";
import { auditSponsorContract } from "./sponsorVerify.js";
import { runDoctor } from "./verify/doctor.js";
import { captureSnapshot } from "./verify/snapshot.js";
import { runWarmupVerification } from "./verify/warmup.js";
import { runBoundaryA } from "./verify/boundaryA.js";
import { runBoundaryB } from "./verify/boundaryB.js";
import { runBonusC } from "./verify/bonusC.js";
import { generateVerificationReport } from "./verify/report.js";
import { bigIntReplacer } from "./verify/helpers.js";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function printHelp(): void {
  console.log(`pharos-guard — Pharos 0x53 Preflight Guard, Receipt Fee-Attribution Auditor & SponsorRegistry Pool Monitor

Usage:
  npm run guard -- <command> [options]

Commands:
  verify-spec                         Verify 0x53 codec & ECDSA recovery against the official Pharos EIP test vector
  doctor [--json]                     Zero-cost pre-run diagnostics (RPC, sponsors, reference app, A/B/C accounts)
  verify-sponsor <addr> [--json]      Audit any sponsor contract (EIP-1967 proxy, 0x1e0cf379, 3 ERC-165 probes, willPay, vault)
  decode <rawTxHex>                   Decode a 14-field 0x53 transaction and recover sender / EOA payer
  monitor [--sponsor <addr>] [--watch <sec>] [--json]
                                      Monitor SponsorRegistry vault balances, pending withdrawals, and ERC-165 health
  preflight --sender <addr> --payer <addr> --to <addr> --data <hex> [--gas <n>] [--value <wei>] [--payer-data <hex>] [--json]
                                      Run full preflight guard (vault + willPay + body revert + gas sizing) before broadcast
  audit <txHash...> [--payer <addr>] [--json]
                                      Parse receipt + tx + balances + SponsorRegistry vault to reconcile exact fee attribution
  snapshot [--label <name>]           Capture account balances, nonces, quotas, and sponsor vault snapshot
  warmup                              Run Challenge Step 1 (FaucetSponsor valid + rejected comparison)
  verify-a                            Run Required Boundary A (Identity & Call Isolation + Account B control)
  verify-b                            Run Required Boundary B (Fee Attribution & Quota Accounting + Account B control)
  verify-c                            Run Optional Bonus C (Concurrent Micro-Pool ordering & <=1 approval check)
  report                              Compile artifacts into reports/VERIFICATION_REPORT.md
`);
}

async function cmdVerifySpec(): Promise<void> {
  // Official test vector from PharosNetwork/pharos-proposal/proposals/sponsored_transaction.md
  const rawTx: Hex =
    "0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb";
  const expectedSender = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
  const expectedPayer = "0x1563915e194d8cfba1943570603f7606a3115508";
  const expectedSenderDigest = "0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761";
  const expectedPayerDigest = "0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143";
  const expectedTxHash = "0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe";

  const decoded = decodeSponsoredTx(rawTx);
  const reencoded = serializeSponsoredTx(decoded);
  const senderDigest = computeSenderDigest(decoded);
  const sender = await recoverSponsoredSender(decoded);
  const payerDigest = computeEoaPayerDigest({
    chainId: decoded.chainId,
    sender,
    nonce: decoded.nonce,
    maxPriorityFeePerGas: decoded.maxPriorityFeePerGas,
    maxFeePerGas: decoded.maxFeePerGas,
    gasLimit: decoded.gasLimit,
  });
  const payer = await recoverEoaPayer(decoded, sender);
  const txHash = keccak256(reencoded);

  const checks: Array<[string, boolean]> = [
    ["Round-trip RLP matches spec", reencoded.toLowerCase() === rawTx.toLowerCase()],
    ["txHash matches spec", txHash.toLowerCase() === expectedTxHash],
    ["sender_digest matches spec", senderDigest.toLowerCase() === expectedSenderDigest],
    ["payer_digest matches spec", payerDigest.toLowerCase() === expectedPayerDigest],
    ["Recovered sender matches spec", sender.toLowerCase() === expectedSender],
    ["Recovered EOA payer matches spec", payer.toLowerCase() === expectedPayer],
  ];

  for (const [label, ok] of checks) {
    console.log(`${ok ? "[PASS]" : "[FAIL]"} ${label}`);
  }
  if (checks.some(([, ok]) => !ok)) {
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  const config = loadConfig();
  const rpc = new PharosRpcClient(config.rpcUrl);
  const asJson = hasFlag(args, "--json");

  switch (cmd) {
    case "verify-spec":
      await cmdVerifySpec();
      return;

    case "doctor": {
      const report = await runDoctor(rpc, config);
      if (asJson) {
        console.log(JSON.stringify(report, bigIntReplacer, 2));
      } else {
        console.log(
          `Pharos Pre-Run Doctor (${report.checkedAt}) — Ready for live verification: ${report.readyForLiveVerification ? "YES" : "NO"}\n`
        );
        for (const c of report.checks) {
          console.log(`  [${c.status}] ${c.name}: ${c.detail}`);
        }
      }
      if (report.checks.some((c) => c.status === "FAIL")) process.exitCode = 1;
      return;
    }

    case "verify-sponsor": {
      const sponsorAddr = (args[1] && !args[1].startsWith("--") ? args[1] : config.coreSponsorAddress) as Address;
      const audit = await auditSponsorContract(rpc, sponsorAddr, {
        registryAddress: config.sponsorRegistryAddress,
        chainId: BigInt(config.chainId),
      });
      if (asJson) {
        console.log(JSON.stringify(audit, bigIntReplacer, 2));
      } else {
        console.log(`Sponsor Audit: ${audit.sponsor} (${audit.kind})`);
        if (audit.isEip1967Proxy) {
          console.log(`  EIP-1967 Proxy -> Implementation: ${audit.implementationAddress}`);
        }
        console.log(`  Deposit Ready (ERC-165): ${audit.depositReady ? "YES" : "NO (LEGACY/WARN)"}`);
        console.log(`  Sponsorship Ready:       ${audit.sponsorshipReady ? "YES" : "NO"}\n`);
        for (const c of audit.checks) {
          console.log(`  [${c.status}] ${c.code}: ${c.message}`);
        }
      }
      if (!audit.sponsorshipReady) process.exitCode = 2;
      return;
    }

    case "decode": {
      const rawTx = args[1] as Hex | undefined;
      if (!rawTx) throw new Error("Provide a raw 0x53 transaction hex string.");
      const decoded = decodeSponsoredTx(rawTx);
      const sender = await recoverSponsoredSender(decoded);
      let eoaPayer: Address | null = null;
      try {
        eoaPayer = await recoverEoaPayer(decoded, sender);
      } catch {
        // Contract payerData is not a 65-byte EOA signature
      }
      console.log(
        JSON.stringify(
          {
            txHash: keccak256(rawTx),
            sender,
            payer: decoded.payer,
            recoveredEoaPayer: eoaPayer,
            decoded,
          },
          bigIntReplacer,
          2
        )
      );
      return;
    }

    case "monitor": {
      const customSponsor = getFlag(args, "--sponsor") as Address | undefined;
      const watchSecRaw = getFlag(args, "--watch");
      const watchSec = watchSecRaw ? Math.max(2, Number(watchSecRaw)) : 0;
      const targets: Array<{ label: string; address: Address }> = customSponsor
        ? [{ label: "CustomSponsor", address: customSponsor }]
        : [
            { label: "WarmupSponsor (FaucetSponsor)", address: config.warmupSponsorAddress },
            { label: "ChallengeSponsor (Step 2)", address: config.coreSponsorAddress },
            ...(config.microPoolSponsorAddress
              ? [{ label: "MicroPoolSponsor", address: config.microPoolSponsorAddress }]
              : []),
          ];

      const prevBalances = new Map<string, bigint>();
      const runOnce = async () => {
        const [blockNumber, results] = await Promise.all([
          rpc.getBlockNumber(),
          Promise.all(
            targets.map((t) =>
              inspectSponsorPool(rpc, t.address, t.label, {
                registryAddress: config.sponsorRegistryAddress,
                blockMaxTxCount: config.guardBlockMaxTxCount,
                blockMaxGasLimit: config.guardBlockMaxGasLimit,
                warnHeadroomRatio: config.guardWaterLevelWarnRatio,
              })
            )
          ),
        ]);

        if (asJson) {
          console.log(JSON.stringify({ timestamp: new Date().toISOString(), blockNumber, results }, bigIntReplacer, watchSec > 0 ? 0 : 2));
        } else {
          if (watchSec > 0) console.log(`\n--- Poll @ ${new Date().toISOString()} ---`);
          console.log(formatPoolMonitorMarkdown(results, blockNumber));
          for (const r of results) {
            const key = r.sponsor.toLowerCase();
            const prev = prevBalances.get(key);
            if (prev !== undefined && prev !== r.vault.lockedBalance) {
              const diff = r.vault.lockedBalance - prev;
              const sign = diff >= 0n ? "+" : "";
              console.log(`  Delta [${r.label}]: ${sign}${formatEther(diff)} PHRS since previous poll`);
            }
            prevBalances.set(key, r.vault.lockedBalance);
          }
        }
        const critical = results.some((r) =>
          ["REGISTRY_PAUSED", "WITHDRAW_PENDING", "BELOW_WATER_LEVEL", "EMPTY"].includes(r.status)
        );
        if (critical && watchSec === 0) process.exitCode = 2;
      };

      await runOnce();
      if (watchSec > 0) {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, watchSec * 1000));
          await runOnce();
        }
      }
      return;
    }

    case "preflight": {
      const sender = getFlag(args, "--sender") as Address | undefined;
      const payer = (getFlag(args, "--payer") as Address | undefined) ?? config.coreSponsorAddress;
      const to = getFlag(args, "--to") as Address | undefined;
      const data = (getFlag(args, "--data") as Hex | undefined) ?? "0x";
      const gasLimit = BigInt(getFlag(args, "--gas") ?? "250000");
      const value = BigInt(getFlag(args, "--value") ?? "0");
      const payerData = (getFlag(args, "--payer-data") as Hex | undefined) ?? "0x";

      if (!sender || !to) {
        throw new Error("preflight requires --sender <addr> and --to <addr>.");
      }

      const [nonce, block, priority] = await Promise.all([
        rpc.getTransactionCount(sender, "latest"),
        rpc.getBlock("latest"),
        rpc.getMaxPriorityFeePerGas(),
      ]);
      const baseFee = block.baseFeePerGas > 0n ? block.baseFeePerGas : await rpc.getGasPrice();

      const report = await runPreflightGuard(
        rpc,
        {
          chainId: BigInt(config.chainId),
          nonce,
          maxPriorityFeePerGas: priority,
          maxFeePerGas: baseFee * 2n + priority,
          gasLimit,
          to,
          value,
          data,
          accessList: [],
          payer,
          payerData,
        },
        sender,
        {
          registryAddress: config.sponsorRegistryAddress,
          maxPolicyGasLimit: config.guardMaxGasLimit,
          blockMaxTxCount: config.guardBlockMaxTxCount,
          blockMaxGasLimit: config.guardBlockMaxGasLimit,
          waterLevelWarnRatio: config.guardWaterLevelWarnRatio,
        }
      );

      if (asJson) {
        console.log(JSON.stringify(report, bigIntReplacer, 2));
      } else {
        console.log(`Verdict: ${report.verdict} (${report.payerKind} payer ${report.payer})`);
        console.log(`Intrinsic gas: ${report.intrinsicGas}`);
        if (report.recommendedGasLimit) {
          console.log(`Recommended gasLimit (with 20% buffer): ${report.recommendedGasLimit}`);
        }
        console.log("");
        for (const c of report.checks) {
          console.log(`  [${c.severity}] ${c.code}: ${c.message}`);
        }
        console.log(`\nNote: ${report.protocolNote}`);
      }
      if (report.verdict === "BLOCK") process.exitCode = 2;
      return;
    }

    case "audit": {
      const knownPayer = getFlag(args, "--payer") as Address | undefined;
      const hashes = args
        .slice(1)
        .filter((a, i, arr) => !a.startsWith("--") && arr[i - 1] !== "--payer") as Hex[];
      if (hashes.length === 0) throw new Error("Provide at least one transaction hash to audit.");

      const audits = await Promise.all(
        hashes.map((h) =>
          auditTransactionFee(rpc, h, {
            registryAddress: config.sponsorRegistryAddress,
            knownPayer,
          })
        )
      );
      const settlements = reconcileBlockSettlements(audits);

      if (asJson) {
        console.log(JSON.stringify({ audits, settlements }, bigIntReplacer, 2));
      } else {
        for (const a of audits) {
          console.log(`\nTx ${a.txHash} (type=${a.txType}, block=${a.blockNumber}, idx=${a.transactionIndex})`);
          console.log(`  Class:       ${a.attributionClass}`);
          console.log(`  Fee Bearer:  ${a.feeBearerRole} (${a.feeBearer})`);
          console.log(`  Fee Owed:    ${formatEther(a.feeOwedWei)} PHRS (${a.gasUsed} gas @ ${a.effectiveGasPriceWei} wei)`);
          console.log(`  Sender Gas:  ${a.senderPaidGasWei !== null ? formatEther(a.senderPaidGasWei) : "N/A"} PHRS`);
          console.log(`  Vault Debit: ${a.vaultBlockDebitWei !== null ? formatEther(a.vaultBlockDebitWei) : "N/A"} PHRS`);
          console.log(`  Logs:        ${a.payerLogCount} payer auth log(s), ${a.bodyLogCount} body log(s)`);
          for (const al of a.authorizationLogs) {
            if (al.kind === "CHALLENGE_QUOTA_RESERVED") {
              console.log(
                `    AuthLog[${al.logIndex}]: ChallengeSponsor QuotaReserved sender=${al.sender} nonce=${al.nonce} reserved=${formatEther(al.reservedCostWei ?? 0n)} remaining=${formatEther(al.remainingAllowanceWei ?? 0n)} PHRS`
              );
            } else if (al.kind === "FAUCET_SPONSOR_ALLOWANCE") {
              console.log(
                `    AuthLog[${al.logIndex}]: FaucetSponsor period=${al.period} spentBefore=${formatEther(al.spentBeforeWei ?? 0n)} reserved=${formatEther(al.reservedCostWei ?? 0n)} remaining=${formatEther(al.remainingAllowanceWei ?? 0n)} PHRS`
              );
            }
          }
          console.log(`  Reconciled:  ${a.reconciled ? "YES" : "NO"}`);
          console.log(`  Summary:     ${a.explanation}`);
        }
        if (settlements.length > 0) {
          console.log("\nBlock Settlement Reconciliation:");
          for (const s of settlements) {
            console.log(`  Block #${s.blockNumber} (${s.payer}): ${s.note}`);
          }
        }
      }
      return;
    }

    case "snapshot": {
      const label = getFlag(args, "--label") ?? "initial";
      const { snapshot, filePath } = await captureSnapshot(rpc, config, label, true);
      console.log(`Saved snapshot "${label}" at block #${snapshot.blockNumber} -> ${filePath}`);
      console.log(formatPoolMonitorMarkdown(snapshot.sponsors, snapshot.blockNumber));
      return;
    }

    case "warmup": {
      const { result, artifactPath } = await runWarmupVerification(rpc, config);
      console.log(`Warmup verification saved -> ${artifactPath}`);
      console.log(`Valid tx:    ${result.validTx.txHash} (rpcAccepted=${result.validTx.rpcAccepted})`);
      console.log(`Rejected tx: rpcAccepted=${result.rejectedTx.rpcAccepted} (${result.rejectedTx.rpcError ?? "ok"})`);
      return;
    }

    case "verify-a": {
      const { report, artifactPath } = await runBoundaryA(rpc, config);
      console.log(`Boundary A report saved -> ${artifactPath} (allPassed=${report.allPassed})`);
      if (!report.allPassed) process.exitCode = 1;
      return;
    }

    case "verify-b": {
      const { report, artifactPath } = await runBoundaryB(rpc, config);
      console.log(`Boundary B report saved -> ${artifactPath} (allPassed=${report.allPassed})`);
      if (!report.allPassed) process.exitCode = 1;
      return;
    }

    case "verify-c": {
      const { report, artifactPath } = await runBonusC(rpc, config);
      console.log(
        `Bonus C report saved -> ${artifactPath} (approvedCount=${report.approvedCount}, atMostOneApproved=${report.atMostOneApproved})`
      );
      if (!report.atMostOneApproved) process.exitCode = 1;
      return;
    }

    case "report": {
      const { filePath, submissionProofPath } = generateVerificationReport(config);
      console.log(`Verification report compiled -> ${filePath}`);
      console.log(`Submission proof written     -> ${submissionProofPath}`);
      return;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
