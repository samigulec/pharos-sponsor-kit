# Fee Attribution & Quota Accounting Methodology

This write-up documents how `pharos-sponsor-kit` attributes gas fees and reconciles sponsorship quotas on **Pharos Atlantic Testnet (`Chain ID: 688689`)** under the native `0x53` Sponsored Transactions specification.

## Why Shared Vault Balance Deltas Alone Are Insufficient

1. **Receipts omit `payer`:** Per the Pharos `0x53` EIP, a sponsored transaction receipt is encoded identically to an EIP-1559 receipt (`rlp([status, cumulative_gas_used, logs_bloom, logs])`) and contains **no `payer` field**.
2. **Block-level vault settlement:** Fees for all sponsored transactions sharing a `payer` in block `N` are aggregated and debited once at block seal (`charged = min(owed, L_prev, L_final)`). On a shared sponsor vault (`TargetedSponsor`), other participants' transactions in the same block also reduce `L_final`.
3. **Rollback asymmetry:** If `willPay(PaymentContext)` returns canonical `true` and the transaction body reverts (`status = 0`), the protocol still charges `gasUsed * effectiveGasPrice` to `payer` and preserves `willPay`'s quota decrement, while rolling back the body's `value` transfer.

## Four-Way Attribution Evidence

For every confirmed transaction, `npm run guard -- audit <txHash>` joins four independent on-chain records:

1. **Transaction Body (`eth_getTransactionByHash`)**: Confirms EIP-2718 `type` (`0x53` vs `0x02`), `from` (`sender`), `payer`, and `value`.
2. **Transaction Receipt (`eth_getTransactionReceipt`)**: Confirms `blockNumber`, `transactionIndex`, `status`, `gasUsed`, `effectiveGasPrice`, and `feeOwed = gasUsed * effectiveGasPrice`.
3. **Sender Ordinary Balance Delta (`eth_getBalance` at `block N-1` vs `block N`)**:
   - On `SPONSORED_SUCCESS` and `SPONSORED_APP_REVERT`: `senderPaidGas = (balance[N-1] - balance[N]) - (status == 1 ? value : 0) == 0`.
   - On `SELF_PAID_DIRECT` (e.g., direct EIP-1559 call to `willPay`): `senderPaidGas >= feeOwed`.
4. **SponsorRegistry Vault & Quota Snapshot (`lockedBalanceOf(payer)` at `N-1` vs `N` + sponsor quota state)**:
   - Confirms `L_prev - L_after >= feeOwed` (and exact match when no external tx shares the block) and verifies Account B's reserved quota remains unaffected by Account A/C tests.

## Expected Outcome Matrix

| Case | Tx Type | On-Chain Status | Who Paid Gas? | Sender Nonce | Sponsor Quota Impact |
| --- | --- | --- | --- | --- | --- |
| Valid sponsored call (`arg > 0`) | `0x53` | `1` (Success) | `payer` vault | `+1` | `-1` (Sender A or B) |
| Application-level revert (`arg == 0`) | `0x53` | `0` (Revert) | `payer` vault | `+1` | `-1` (Preflight catches before broadcast) |
| Direct call to `willPay()` | `0x02` | `1` / `0` | `sender` EOA | `+1` | `0` (self-paid) |
| Rejected sponsored request (`willPay == false`) | `0x53` | Not included | Nobody (`0`) | `+0` | `0` (rolled back) |
| Account B Control Tx | `0x53` | `1` (Success) | `payer` vault | `+1` | `-1` (Account B quota proven intact) |
