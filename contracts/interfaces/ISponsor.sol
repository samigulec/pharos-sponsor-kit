// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Single call descriptor passed inside PaymentContext.calls (length 1 for 0x53 tx).
struct Call {
    address to;
    uint256 value;
    bytes data;
}

/// @notice 8-field PaymentContext defined by the Pharos Sponsored Transactions (0x53) EIP.
struct PaymentContext {
    uint256 chainId;
    address sender;
    uint64 nonce;
    uint64 gasLimit;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    Call[] calls;
    bytes payerData;
}

/// @title ISponsor
/// @notice Contract payer authorization interface.
///         Function selector & ERC-165 interface ID: 0x1e0cf379
interface ISponsor {
    function willPay(PaymentContext calldata ctx) external returns (bool willing);
}
