# Pharos Atlantic Testnet — Verification & Fee-Attribution Report

- **Generated:** 2026-12-13T23:00:57.707Z
- **Network:** Pharos Atlantic Testnet (Chain ID `688689`)
- **SponsorRegistry:** `0x6971878d08a820dcd2ac83a879752788ade4f6c5`
- **Warmup Sponsor (FaucetSponsor):** `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`
- **Challenge Sponsor (Step 2):** `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- **Reference App:** `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` (`run(uint256)`)

## Initial & Final Account / Quota Snapshots

- **Initial Snapshot Block:** `#34588732` (2026-12-13T22:58:22.630Z)
- **Final Snapshot Block:** `#34588842` (2026-12-13T23:00:01.132Z)

| Account | Address | Initial Balance | Final Balance | Initial Budget | Final Budget |
| --- | --- | ---: | ---: | ---: | ---: |
| Account A | `0xC8ADc73c066E6Ae4A43fB317CA64e9D6a4C9e7a9` | 0.019979 PROS | 0.019886753 PROS | 0.02 PROS | 0.0195 PROS |
| Account B | `0x6342386A8B6e9D205885344c23c5411F2Afc4490` | 0.019979 PROS | 0.019979 PROS | 0.01 PROS | 0.0097 PROS |
| Account C | `0x564B4d3B9c2B3C1D67e055EF4136bbc96AaCC06a` | 0.019979 PROS | 0.019921408 PROS | 0 PROS | 0 PROS |

## 2. Boundary Case A — Identity & Call Isolation

Overall status: **PASS**

| Case | Actor | Preflight | Policy Preview | Attribution / Outcome | Confirmed Tx | Quota Delta | Result |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| A1_IDENTITY_SPOOF | Account C | BLOCK | InsufficientBudget | SPONSOR_DECLINED_ON_CHAIN | [0x8fddfc89...](https://atlantic.pharosscan.xyz/tx/0x8fddfc89ea210568c56ad3843f7217a134177001a4fcd9fdc81402965781a307) | 0 PROS | PASS |
| A2_SELECTOR_TAMPER | Account A | BLOCK | WrongSelector | SPONSOR_DECLINED_ON_CHAIN | [0x2c5c70a6...](https://atlantic.pharosscan.xyz/tx/0x2c5c70a6b111a30aba99252f972b8132487ace2907a4ee0d4d9a06dfc9434731) | 0 PROS | PASS |
| A3_NONZERO_VALUE_AND_GAS_CAP | Account A | BLOCK | NonZeroValue | SPONSOR_DECLINED_ON_CHAIN | [0x8fa13129...](https://atlantic.pharosscan.xyz/tx/0x8fa131293b2ffe79ff5645d0cffdeb2f3de21e8dbfe1ba9a9f155218e04baf2b) | 0 PROS | PASS |
| CONTROL_ACCOUNT_B | Account B | WARN | Approved | SPONSORED_SUCCESS | [0x3eacad82...](https://atlantic.pharosscan.xyz/tx/0x3eacad82f6e535a9e6ee8f2643c3450444e2f3aa4b780c7d0eda39a7c945e377) | 0.00015 PROS | PASS |

## 3. Boundary Case B — Fee Attribution & Quota Accounting

Overall status: **PASS**

| Step | Tx Hash | Type | Attribution | Fee Owed | Sender Gas Delta | Sponsor Quota Delta | Auth Logs |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| B1_SPONSORED_SUCCESS | [0xc970920c...](https://atlantic.pharosscan.xyz/tx/0xc970920c2425ac6066dbba381bd1b7c300db5741ab73a217e4d3677257bc55f6) | `0x53` | SPONSORED_SUCCESS | 0.000034266 PROS | 0 PROS | 0.00015 PROS | 1 |
| B2_SPONSORED_APP_REVERT | [0x27d3eba0...](https://atlantic.pharosscan.xyz/tx/0x27d3eba0626ec9310131430e0dab552cc64f70fcca2f17ee2d5837b180f4fca1) | `0x53` | SPONSORED_APP_REVERT | 0.000034233 PROS | 0 PROS | 0.00015 PROS | 1 |
| B3_SELF_PAID_DIRECT_WILLPAY | [0x3f8b84dc...](https://atlantic.pharosscan.xyz/tx/0x3f8b84dcfdf163387c255af5aec6e0b22c961489246494c7c95f6bedec042bd1) | `0x2` | SELF_PAID_DIRECT | 0.000036865 PROS | 0.000036865 PROS | N/A | 0 |
| B4_REJECTED_ACCOUNT_C | [0x1247b76f...](https://atlantic.pharosscan.xyz/tx/0x1247b76f88c74cf3b5ae67f019158ed2f585bcd758ddf6c4831e1687023a4421) | `0x53` | SPONSOR_DECLINED_ON_CHAIN | 0.000028612 PROS | 0.000028612 PROS | 0 PROS | 0 |
| B5_CONTROL_ACCOUNT_B | [0x23e1f634...](https://atlantic.pharosscan.xyz/tx/0x23e1f634a559edea715d0e5c3b638b22349c2cf61f3332a62331b857e6ecc6d2) | `0x53` | SPONSORED_SUCCESS | 0.000034266 PROS | 0 PROS | 0.00015 PROS | 1 |

### Key Forensic Findings

- **Approved Success (`B1` & `B5` Control):** `type=0x53`, `status=1`, `QuotaReserved` log emitted by `ChallengeSponsor`, sender ordinary balance paid `0 PROS` gas, `ChallengeSponsor` budget decreased by `gasLimit * maxFeePerGas` (`0.00015 PROS`), and `SponsorRegistry` settled exact `gasUsed * effectiveGasPrice` (`0.000034266 PROS`).
- **Approved Application Revert (`B2` `run(0)`):** Preflight Guard blocked broadcast with `BODY_REVERT_RISK (ZeroInput())`. Intentionally broadcasting proved that `willPay` approval still emits `QuotaReserved`, reduces Account A's sponsor budget (`-0.00015 PROS`), and charges `gasUsed * effectiveGasPrice` (`0.000034233 PROS`) to `ChallengeSponsor` while Account A pays `0 PROS` gas.
- **Self-Paid Direct Call (`B3`):** Standard EIP-1559 (`0x02`) call to `ChallengeSponsor.willPay()` debited exact gas (`0.000036865 PROS`) directly from Account A's EOA balance (and because `msg.sender == ctx.sender`, Account A's own budget decreased by `200,000 * 1 gwei = 0.0002 PROS`, reconciling `0.02 - 0.00015 - 0.00015 - 0.0002 = 0.0195 PROS` to the exact wei).
- **Sponsor Decline (`A1`/`A2`/`A3`/`B4`):** Distinguished from app-level revert by **0 `QuotaReserved` logs**, **0 PROS** sponsor budget deduction, and sender EOA paying gas directly when included as a failed receipt (`SPONSOR_DECLINED_ON_CHAIN`, reconciling Account C's `0.019979 - 0.00002898 - 0.000028612 = 0.019921408 PROS` to the exact wei).
- **Account B Control (`Boundary A` & `B5`):** Both succeeded cleanly with `0 PROS` sender gas (`0.019979 -> 0.019979 PROS`) and `0.00015 PROS` reserved each (`0.01 -> 0.0097 PROS`), proving Account B's reserved quota remained completely isolated.

### Block-Level Settlement Reconciliation

- **Block #34588801** (payer `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`): Exact match: 1 audited 0x53 tx(s) account for 100% of block 34588801 vault settlement.
- **Block #34588812** (payer `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`): Exact match: 1 audited 0x53 tx(s) account for 100% of block 34588812 vault settlement.
- **Block #34588838** (payer `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`): Exact match: 1 audited 0x53 tx(s) account for 100% of block 34588838 vault settlement.
