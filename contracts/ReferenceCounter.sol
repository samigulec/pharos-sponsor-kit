// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ReferenceCounter
/// @notice Reproducible reference target matching the challenge behavior:
///         - Positive integers succeed and record per-sender state (preserving msg.sender).
///         - Passing 0 triggers an application-level revert (proving app reverts still charge sponsor gas & quota).
contract ReferenceCounter {
    mapping(address => uint256) public lastValue;
    mapping(address => uint256) public callCount;

    event Submitted(address indexed sender, uint256 value, uint256 count);

    error ZeroNotAllowed();

    function submit(uint256 value) external returns (uint256) {
        if (value == 0) revert ZeroNotAllowed();
        lastValue[msg.sender] = value;
        uint256 next = callCount[msg.sender] + 1;
        callCount[msg.sender] = next;
        emit Submitted(msg.sender, value, next);
        return next;
    }

    /// @notice Secondary selector useful for testing selector-allowlist isolation (Boundary A).
    function unapprovedAction(uint256 value) external returns (uint256) {
        lastValue[msg.sender] = value;
        return value;
    }
}
