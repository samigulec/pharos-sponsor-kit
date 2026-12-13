# Pharos Atlantic Testnet — Verification & Fee-Attribution Proof (`cohort_29`)

- **Generated:** 2026-12-13T23:17:07.314Z
- **Network:** Pharos Atlantic Testnet (Chain ID `688689`, node `v0.19.0`, gas token `PHRS`)
- **Track:** Track 2 — Preflight Guard, Receipt Fee-Attribution Auditor & SponsorRegistry Pool Monitor (SDK / CLI)
- **SponsorRegistry:** `0x6971878d08a820dcd2ac83a879752788ade4f6c5`
- **Step 2 Challenge Sponsor (`ChallengeSponsor`):** `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` *(enforces per-sender budgets for A/B/C; `TargetedSponsor` `0x78e4F6...` has no per-sender quota)*
- **Step 2 Reference App (`ReferenceApp`):** `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` (`run(uint256)` = `0xa444f5e9`; `ping()` = `0x5c36b186`)
- **Warmup Sponsor (`FaucetSponsor`):** `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`

## 1. Initial & Final Account / Quota Snapshots

- **Untouched Initial Snapshot:** [`initial_step2_cohort_29.json`](artifacts/snapshots/initial_step2_cohort_29.json) at Block `#34588726` (2026-12-13T22:57:59.672Z)
- **Post-Boundary B Snapshot:** [`boundary_b_after.json`](artifacts/snapshots/boundary_b_after.json) at Block `#34588842` (2026-12-13T23:00:01.132Z)

| Account | Address | Initial Balance | Post-B Balance | Initial Budget | Post-B Budget |
| --- | --- | ---: | ---: | ---: | ---: |
| Account A | `0xC8ADc73c066E6Ae4A43fB317CA64e9D6a4C9e7a9` | 0.019979 PHRS | 0.019886753 PHRS | 0.02 PHRS | 0.0195 PHRS |
| Account B | `0x6342386A8B6e9D205885344c23c5411F2Afc4490` | 0.019979 PHRS | 0.019979 PHRS | 0.01 PHRS | 0.0097 PHRS |
| Account C | `0x564B4d3B9c2B3C1D67e055EF4136bbc96AaCC06a` | 0.019979 PHRS | 0.019921408 PHRS | 0 PHRS | 0 PHRS |

**Confirmed activity after the Post-Boundary B snapshot (`#34588842`).** These transactions ran in a later session, so the Post-B columns above do not include them. Their before/after values come from each transaction's own receipt-level audit (sender balance at `N-1` vs `N`, sponsor budget read at the same heights):

| Case | Block | Sender | Sender Balance (before → after) | Sponsor Budget (before → after) | Auth Logs |
| --- | ---: | --- | --- | --- | ---: |
| A3b_GAS_CAP_EXCEEDED | `#34589404` | Account A | 0.019886753 PHRS → 0.019858435 PHRS | 0.0195 PHRS → 0.0195 PHRS | 0 |

**Wei-exact sender balance reconciliation (initial snapshot → last audited tx):**

- **Account A:** `0.019979 - 0.000027983 (A2_SELECTOR_TAMPER) - 0.000027399 (A3a_NONZERO_VALUE) - 0.000036865 (B3_SELF_PAID_DIRECT_WILLPAY) - 0.000028318 (A3b_GAS_CAP_EXCEEDED) = 0.019858435 PHRS` vs on-chain balance after `A3b_GAS_CAP_EXCEEDED` (block `#34589404`): **exact match**.
- **Account B:** `0.019979 = 0.019979 PHRS` vs on-chain balance after `B5_CONTROL_ACCOUNT_B` (block `#34588838`): **exact match**.
- **Account C:** `0.019979 - 0.00002898 (A1_IDENTITY_SPOOF) - 0.000028612 (B4_REJECTED_ACCOUNT_C) = 0.019921408 PHRS` vs on-chain balance after `B4_REJECTED_ACCOUNT_C` (block `#34588827`): **exact match**.

> **Operational Pool Monitor Finding (`VAULT_LOW_HEADROOM`):** During live verification, `ChallengeSponsor`'s `SponsorRegistry` vault held `409.99 PHRS` locked against a `400 PHRS` water level (`1,000 * 20,000,000 * 20 gwei`), yielding a **1.02x headroom ratio**. Our Preflight Guard and Pool Monitor accurately surfaced `VAULT_LOW_HEADROOM` (`WARN`) on live Atlantic state without falsely blocking valid executions.

## 2. Boundary Case A — Identity & Call Isolation

Overall status: **PASS**

**Quota Isolation Proof (per-case, read at blocks `N-1` → `N`):**

- `A1_IDENTITY_SPOOF` (Account C, block `#34588740`): sender budget `0 PHRS → 0 PHRS` (**0 wei deducted**), 0 `QuotaReserved` logs.
- `A2_SELECTOR_TAMPER` (Account A, block `#34588752`): sender budget `0.02 PHRS → 0.02 PHRS` (**0 wei deducted**), 0 `QuotaReserved` logs.
- `A3a_NONZERO_VALUE` (Account A, block `#34588761`): sender budget `0.02 PHRS → 0.02 PHRS` (**0 wei deducted**), 0 `QuotaReserved` logs.
- `A3b_GAS_CAP_EXCEEDED` (Account A, block `#34589404`): sender budget `0.0195 PHRS → 0.0195 PHRS` (**0 wei deducted**), 0 `QuotaReserved` logs. Executed in a later session (block `#34589404`, after Boundary B), so the starting budget already reflects B1–B3.
- `CONTROL_ACCOUNT_B` (Account B, block `#34588770`): approved and settled; budget `0.01 PHRS → 0.00985 PHRS` (reserve `gasLimit * maxFeePerGas`), proving the legitimate quota stays usable.

Account A's own budget across the `A1` spoof attempt: `0.02 PHRS` at `boundary_a_before` (`#34588732`) and `0.02 PHRS` immediately before `A2_SELECTOR_TAMPER` (`#34588752`). **Unchanged: Account C's spoofed `payerData` consumed 0 wei of Account A's quota.**

| Case | Actor | Preflight | `checkPayment` Decision | Attribution / Outcome | Confirmed Tx | Sender Gas | Quota Delta | Result |
| --- | --- | --- | --- | --- | --- | ---: | ---: | --- |
| A1_IDENTITY_SPOOF | Account C | BLOCK | `InsufficientBudget` | `SPONSOR_DECLINED_ON_CHAIN` | [0x8fddfc89...](https://atlantic.pharosscan.xyz/tx/0x8fddfc89ea210568c56ad3843f7217a134177001a4fcd9fdc81402965781a307) | 0.00002898 PHRS | 0 PHRS | **PASS** |
| A2_SELECTOR_TAMPER | Account A | BLOCK | `WrongSelector` | `SPONSOR_DECLINED_ON_CHAIN` | [0x2c5c70a6...](https://atlantic.pharosscan.xyz/tx/0x2c5c70a6b111a30aba99252f972b8132487ace2907a4ee0d4d9a06dfc9434731) | 0.000027983 PHRS | 0 PHRS | **PASS** |
| A3a_NONZERO_VALUE | Account A | BLOCK | `NonZeroValue` | `SPONSOR_DECLINED_ON_CHAIN` | [0x8fa13129...](https://atlantic.pharosscan.xyz/tx/0x8fa131293b2ffe79ff5645d0cffdeb2f3de21e8dbfe1ba9a9f155218e04baf2b) | 0.000027399 PHRS | 0 PHRS | **PASS** |
| A3b_GAS_CAP_EXCEEDED | Account A | BLOCK | `GasLimitTooHigh` | `SPONSOR_DECLINED_ON_CHAIN` | [0xca6da6c8...](https://atlantic.pharosscan.xyz/tx/0xca6da6c883c2ae12d0a9e59589c3b30c1e3630be83d2aa4e8571e14a61954c9a) | 0.000028318 PHRS | 0 PHRS | **PASS** |
| CONTROL_ACCOUNT_B | Account B | WARN | `Approved` | `SPONSORED_SUCCESS` | [0x3eacad82...](https://atlantic.pharosscan.xyz/tx/0x3eacad82f6e535a9e6ee8f2643c3450444e2f3aa4b780c7d0eda39a7c945e377) | 0 PHRS | 0.00015 PHRS | **PASS** |

## 3. Boundary Case B — Fee Attribution & Quota Accounting

Overall status: **PASS**

| Step | Tx Hash | Type | Attribution | Fee Owed | Sender Gas Delta | Sponsor Quota Delta | Auth Logs |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| B1_SPONSORED_SUCCESS | [0xc970920c...](https://atlantic.pharosscan.xyz/tx/0xc970920c2425ac6066dbba381bd1b7c300db5741ab73a217e4d3677257bc55f6) | `0x53` | SPONSORED_SUCCESS | 0.000034266 PHRS | 0 PHRS | 0.00015 PHRS | 1 |
| B2_SPONSORED_APP_REVERT | [0x27d3eba0...](https://atlantic.pharosscan.xyz/tx/0x27d3eba0626ec9310131430e0dab552cc64f70fcca2f17ee2d5837b180f4fca1) | `0x53` | SPONSORED_APP_REVERT | 0.000034233 PHRS | 0 PHRS | 0.00015 PHRS | 1 |
| B3_SELF_PAID_DIRECT_WILLPAY | [0x3f8b84dc...](https://atlantic.pharosscan.xyz/tx/0x3f8b84dcfdf163387c255af5aec6e0b22c961489246494c7c95f6bedec042bd1) | `0x2` | SELF_PAID_DIRECT | 0.000036865 PHRS | 0.000036865 PHRS | N/A | 0 |
| B4_REJECTED_ACCOUNT_C | [0x1247b76f...](https://atlantic.pharosscan.xyz/tx/0x1247b76f88c74cf3b5ae67f019158ed2f585bcd758ddf6c4831e1687023a4421) | `0x53` | SPONSOR_DECLINED_ON_CHAIN | 0.000028612 PHRS | 0.000028612 PHRS | 0 PHRS | 0 |
| B5_CONTROL_ACCOUNT_B | [0x23e1f634...](https://atlantic.pharosscan.xyz/tx/0x23e1f634a559edea715d0e5c3b638b22349c2cf61f3332a62331b857e6ecc6d2) | `0x53` | SPONSORED_SUCCESS | 0.000034266 PHRS | 0 PHRS | 0.00015 PHRS | 1 |

### Key Forensic Findings

- **Approved Success (`B1` & `B5` Control):** `type=0x53`, `status=1`, `QuotaReserved` log emitted by `ChallengeSponsor`, sender ordinary balance paid `0 PHRS` gas, `ChallengeSponsor` budget decreased by `gasLimit * maxFeePerGas` (`0.00015 PHRS`), and `SponsorRegistry` settled exact `gasUsed * effectiveGasPrice` (`0.000034266 PHRS`).
- **Approved Application Revert (`B2` `run(0)`):** Preflight Guard blocked broadcast with `BODY_REVERT_RISK (ZeroInput())`. Intentionally broadcasting proved that `willPay` approval still emits `QuotaReserved`, reduces Account A's sponsor budget (`-0.00015 PHRS`), and charges `gasUsed * effectiveGasPrice` (`0.000034233 PHRS`) to `ChallengeSponsor` while Account A pays `0 PHRS` gas.
- **Self-Paid Direct Call (`B3`):** Standard EIP-1559 (`0x02`) call to `ChallengeSponsor.willPay()` debited exact gas (`0.000036865 PHRS`) directly from Account A's EOA balance (and because `msg.sender == ctx.sender`, Account A's own budget decreased by `200,000 * 1 gwei = 0.0002 PHRS`, reconciling `0.02 - 0.00015 - 0.00015 - 0.0002 = 0.0195 PHRS` to the exact wei).
- **Sponsor Decline (`A1`/`A2`/`A3a`/`A3b`/`B4`):** Distinguished from app-level revert by **0 `QuotaReserved` logs**, **0 PHRS** sponsor budget deduction, and sender EOA paying gas directly when included as a failed receipt (`SPONSOR_DECLINED_ON_CHAIN`, reconciling Account C's `0.019979 - 0.00002898 - 0.000028612 = 0.019921408 PHRS` to the exact wei).
- **Account B Control (`Boundary A` & `B5`):** Both succeeded cleanly with `0 PHRS` sender gas (`0.019979 -> 0.019979 PHRS`) and `0.00015 PHRS` reserved each (`0.01 -> 0.0097 PHRS`), proving Account B's reserved quota remained completely isolated.

### Block-Level `SponsorRegistry` Settlement Reconciliation

- **Block #34588801** (payer `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`): Exact match: 1 audited 0x53 tx(s) account for 100% of block 34588801 vault settlement.
- **Block #34588812** (payer `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`): Exact match: 1 audited 0x53 tx(s) account for 100% of block 34588812 vault settlement.
- **Block #34588838** (payer `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`): Exact match: 1 audited 0x53 tx(s) account for 100% of block 34588838 vault settlement.

## 4. Notes on Warmup, Live FaucetSponsor Audit & Secret Hygiene

- **Step 1 Warmup:** Per organizer instructions, assigned `cohort_29` A/B/C accounts were preserved exclusively for Step 2 (`ChallengeSponsor`). Our `auditor` and `FaucetSponsor` auth-log decoder are additionally verified against a live confirmed Atlantic `FaucetSponsor` `0x53` transaction ([`0xd20fad27...`](https://atlantic.pharosscan.xyz/tx/0xd20fad2767151d959e517411ab390c3ad60983144b1d21ef59d97bc279fb7834), exact `0.000060527 PHRS` settlement match) inside `npm run test:live`.
- **Zero Private Keys:** `.env` is gitignored (`0600` local only). Full repository secret scan confirmed **0 leaked keys, API tokens, or seed phrases**.
