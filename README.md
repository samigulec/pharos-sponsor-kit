# Pharos Sponsor Kit (`pharos-guard`)

> **Track 2 Submission — Build Gasless on Pharos: Developer Challenge (Atlantic Testnet `v0.19.0`, Chain ID `688689`, starter baseline `v0.20.0`)**
>
> **On-Chain Proof & Fee-Attribution Report:** See **[SUBMISSION_PROOF.md](SUBMISSION_PROOF.md)** (10 confirmed Atlantic PharosScan transactions across Boundary A, Boundary B, and two clean Account B controls — 100% wei-reconciled).
>
> A reusable TypeScript (`viem`) SDK, CLI (`pharos-guard`), and reference Solidity policy sponsor built from scratch for **Pharos native `0x53` sponsored transactions**:
> 1. **Spec-Exact `0x53` Codec & Signer** — 14-field EIP-2718 RLP encoder/decoder, `sender_digest`, EOA `payer_digest` (`0x53 || 0x00 || ...`), EIP-2 low-`s` enforcement, and 8-field `PaymentContext` (`0x1e0cf379`) ABI builder — verified byte-for-byte against the official Pharos EIP test vector.
> 2. **7-Stage Preflight Guard** — Catches unactivated senders (`errcode 80004`), 20M protocol gas caps, `SponsorRegistry.maxGasPriceOf()` water-level headroom, `ChallengeSponsor.checkPayment()` 10-enum decisions, revert-prone target calls (`ZeroInput()`), and mis-sized gas limits **before broadcast**.
> 3. **4-Way Receipt Parser & Block Settlement Reconciler** — Reconciles who paid gas (`SPONSOR_VAULT` vs `SENDER_EOA`) across `SPONSORED_SUCCESS`, `SPONSORED_APP_REVERT`, `SPONSOR_DECLINED_ON_CHAIN`, and `SELF_PAID_DIRECT` by joining tx metadata, receipts, decoded `QuotaReserved` / `FaucetSponsor` auth logs, sender balance deltas, and `SponsorRegistry` block-level settlement (`N-1` vs `N`).
> 4. **SponsorRegistry Pool Monitor & Contract Auditor** — Live pool headroom monitor (with `--watch <sec>` polling & balance deltas) plus `verify-sponsor` (EIP-1967 proxy resolution, 30k-gas 3-probe ERC-165 check, `0x1e0cf379` check, `SELFDESTRUCT`-free static bytecode check).
> 5. **Reproducible Verification Harness & Pre-Run Doctor** — Zero-cost `npm run doctor` plus one-command runners for Snapshots, Boundary A, Boundary B, Optional Bonus C, and automatic `SUBMISSION_PROOF.md` generation.
> 6. **Self-Deployable Reference Policy Contract (`contracts/GuardedPolicySponsor.sol`)** — Full `ISponsor` (`0x1e0cf379`) + `IERC165` (`0x01ffc9a7`) sponsor contract + `ReferenceCounter.sol` + `npm run deploy:self` so any reviewer can reproduce without assigned accounts.

---

## How This Differs From the Official Starter Kit

This repository was engineered from scratch in strict TypeScript (`viem`) as an original reusable developer toolkit rather than a fork or port of [`code-tsao/pharos-sponsored-tx-challenge-starter-kit`](https://github.com/code-tsao/pharos-sponsored-tx-challenge-starter-kit) (`v0.20.0`). While it tests the same canonical Step 2 `ChallengeSponsor` + `ReferenceApp` boundaries, it adds production capabilities not present in the starter kit:

| Capability | Official Starter Kit (`v0.20.0`) | `pharos-sponsor-kit` (This Submission) |
| --- | --- | --- |
| Implementation & Types | Plain JS (`ethers`) scripts | Strict TypeScript ESM SDK (`dist/` + `.d.ts`) + `pharos-guard` CLI (`viem`) |
| `0x53` EIP Spec Codec | Basic `0x53` encoder | Full 14-field codec + EOA `0x00` domain-separated `payer_digest` + EIP-2 low-`s` checks verified against official EIP test vector (`npm run verify:spec`) |
| Preflight Guard | 3 checks (existence, static watermark, `eth_call`) | **7-stage guard**: `SENDER_NOT_ACTIVATED` (`80004`), 20M protocol gas cap, dynamic `maxGasPriceOf()` water-level headroom (`VAULT_LOW_HEADROOM`), 10-enum `checkPayment()` preview, canonical 32-byte `willPay` check, body revert decoder, and gas sizing |
| Receipt & Settlement Forensics | Receipt + sender balance + `QuotaReserved` | Adds **block-level `SponsorRegistry` settlement reconciliation (`N-1` vs `N`)** + live `FaucetSponsor` auth-log decoder + 4-way classification (`SPONSOR_DECLINED_ON_CHAIN` vs `SPONSORED_APP_REVERT`) |
| Sponsor Contract Auditor (`verify-sponsor`) | Not included | EIP-1967 proxy resolution, 30k-gas 3-probe ERC-165 check, `0x1e0cf379` check, `willPay` dry-run, and static `SELFDESTRUCT (0xff)` opcode check |
| Pool Monitor (`monitor --watch`) | One-shot `preflight` balance read | Dedicated `SponsorRegistry` pool health classifier (`HEALTHY` / `LOW_HEADROOM` / `WITHDRAW_PENDING` / `BELOW_WATER_LEVEL`) + continuous `--watch` polling with balance deltas |
| Pre-Run Diagnostics & Self-Deploy | Manual `.env` setup | Zero-cost `npm run doctor`, safe gitignored `npm run import:pack`, `npm run deploy:self`, 24 offline/E2E tests + live Atlantic integration tests + GitHub Actions CI |

> **Why Step 2 targets `ChallengeSponsor` (`0xfa219F...`):** Per the Step 2 organizer announcement and starter kit `v0.20.0`, `ChallengeSponsor` enforces isolated per-sender budgets for assigned A/B/C accounts (`0.02` / `0.01` / `0 PHRS`), whereas the public `TargetedSponsor` (`0x78e4F6...`) listed in the initial Notion overview has no per-sender quota and would sponsor Account C as well. *(Note: Atlantic Testnet's native gas token is `PHRS`, also referred to as `PROS` in some campaign announcements.)*

---

## Architecture

```text
pharos-gasless-challenge/
├── contracts/
│   ├── interfaces/            # IERC165, ISponsor (8-field PaymentContext), ISponsorRegistry
│   ├── GuardedPolicySponsor.sol  # Allowlist + gas cap + quota/cooldown + sender-bound voucher
│   └── ReferenceCounter.sol   # Positive int succeeds; 0 triggers app-level revert
├── src/
│   ├── tx0x53.ts              # 14-field EIP-2718 0x53 RLP codec, signing & PaymentContext ABI
│   ├── rpc.ts                 # Atlantic Testnet JSON-RPC + SponsorRegistry + ERC-165 prober
│   ├── preflight.ts           # 7-stage Preflight Guard (catches app reverts & bad gas sizing)
│   ├── auditor.ts             # Receipt parser + sender/vault balance & block settlement reconciler
│   ├── monitor.ts             # Live SponsorRegistry pool & water-level monitor
│   ├── cli.ts                 # `pharos-guard` CLI entrypoint
│   └── verify/                # snapshot, warmup, boundaryA, boundaryB, bonusC, report
├── test/                      # Vitest unit tests (spec vector, guard, auditor, monitor)
└── docs/FEE_ATTRIBUTION_TEMPLATE.md
```

---

## Quickstart

### 1. Install & Verify Locally (Zero Testnet Quota Required)

```bash
npm install
npm run compile:contracts
npm test
npm run verify:spec
npm run build
```

### 2. Inspect Live Atlantic Testnet Sponsor Pools & Contracts (Read-Only)

No private keys required:

```bash
# Check SponsorRegistry vault balances, pending withdrawals, and ERC-165 health
npm run monitor

# Continuous polling mode (prints balance deltas every 15s)
npm run guard -- monitor --watch 15

# Audit any sponsor contract (EIP-1967 proxy resolution, 0x1e0cf379, 3 ERC-165 probes, willPay dry-run, vault)
npm run guard -- verify-sponsor 0x78e4F60a08118F57b63f063bAC296cC38a4adA66

# Run live read-only Atlantic Testnet integration tests (audits a real confirmed 0x53 tx to the exact wei)
npm run test:live
```

This queries live Atlantic Testnet (`Chain ID 688689`) `SponsorRegistry` (`0x6971878d08a820dcd2ac83a879752788ade4f6c5`) for both `FaucetSponsor` (`0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`) and `TargetedSponsor` (`0x78e4F60a08118F57b63f063bAC296cC38a4adA66`).

### 3. Configure Challenge Accounts (or Self-Deploy)

Copy `.env.example` to `.env` (never commit `.env` or private keys):

```bash
cp .env.example .env
```

Set your dedicated Alchemy/ZAN Atlantic RPC URL (recommended over the rate-limited public RPC), `REFERENCE_APP_ADDRESS`, `MICRO_POOL_SPONSOR_ADDRESS` (for Bonus C), and assigned `ACCOUNT_A_PRIVATE_KEY`, `ACCOUNT_B_PRIVATE_KEY`, `ACCOUNT_C_PRIVATE_KEY`.

**Zero-cost pre-run diagnostics (recommended before spending any fixed A/B quota):**

```bash
npm run doctor
```

**Independent reproduction without assigned challenge accounts:**

```bash
npm run deploy:self
```

This deploys `ReferenceCounter` and `GuardedPolicySponsor` (`ISponsor` `0x1e0cf379` + `IERC165`) and prints ready-to-use `.env` overrides.

---

## CLI Usage

### Preflight a `0x53` Sponsored Transaction Before Broadcast

```bash
npm run guard -- preflight \
  --sender 0xYourSender \
  --payer 0x78e4F60a08118F57b63f063bAC296cC38a4adA66 \
  --to 0xReferenceApp \
  --data 0xYourCalldata \
  --gas 250000
```

> **Protocol Note:** Preflight checks catch avoidable reverts and mis-sized gas limits **before broadcast**, saving sponsor budgets. They do not change the Pharos protocol rule that any included `0x53` application revert still consumes sponsor quota and charges gas to the payer.

### Audit Fee Attribution for Confirmed Transactions

```bash
npm run guard -- audit <txHash1> <txHash2> --payer 0x78e4F60a08118F57b63f063bAC296cC38a4adA66
```

### Decode Any Raw `0x53` Transaction

```bash
npm run guard -- decode 0x53...
```

---

## Reproducible Challenge Verification Commands

Run in order once `.env` is configured:

```bash
# 1. Capture initial account balances, nonces, quotas, and SponsorRegistry vault snapshot
npm run snapshot

# 2. (Optional Step 1) Warmup on a separate non-A/B/C wallet via FaucetSponsor
#    Note: For cohort_29 Step 2 submission, A/B/C were preserved exclusively for ChallengeSponsor.
npm run verify:warmup

# 3. Required Boundary Case A — Identity & Call Isolation (A1, A2, A3a, A3b) + Account B Control
npm run verify:a

# 4. Required Boundary Case B — Fee Attribution & Quota Accounting (B1–B5) + Account B Control
npm run verify:b

# 5. Optional Bonus C — Concurrent Requests on 1-Slot Micro-Pool (requires MICRO_POOL_SPONSOR_ADDRESS)
npm run verify:c

# 6. Compile confirmed tx hashes, explorer links & fee-attribution tables into SUBMISSION_PROOF.md & reports/VERIFICATION_REPORT.md
npm run report
```

All structured JSON evidence is saved under `artifacts/` and compiled into `reports/VERIFICATION_REPORT.md`.

---

## Confirmed On-Chain Verification Evidence (`cohort_29`)

See **[reports/VERIFICATION_REPORT.md](reports/VERIFICATION_REPORT.md)** for the full initial & final account/quota snapshots, confirmed Atlantic PharosScan transaction hashes (Boundary A, Boundary B, and Account B controls), `QuotaReserved` authorization log breakdowns, and block-level `SponsorRegistry` settlement reconciliation.

---

## Atlantic Testnet Reference Addresses

| Resource | Address / URL |
| --- | --- |
| Network | Pharos Atlantic Testnet (`Chain ID: 688689`) |
| Public RPC | `https://atlantic.dplabs-internal.com/` |
| Explorer | `https://atlantic.pharosscan.xyz/` |
| SponsorRegistry | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |
| Warmup Sponsor (`FaucetSponsor`) | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` |
| Step 2 Challenge Sponsor (`ChallengeSponsor`) | `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` |
| Step 2 Reference App (`ReferenceApp`, `run(uint256)` = `0xa444f5e9`) | `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` |
| Public Example Sponsor (`TargetedSponsor`) | `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` |

## Security & Hygiene

- Private keys are loaded exclusively from local `.env` (gitignored) and never written to logs, snapshots, or artifacts.
- See [docs/FEE_ATTRIBUTION_TEMPLATE.md](docs/FEE_ATTRIBUTION_TEMPLATE.md) for the complete fee-reconciliation methodology.
