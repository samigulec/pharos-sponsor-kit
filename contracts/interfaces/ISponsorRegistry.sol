// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ISponsorRegistry
/// @notice Interface matching the live Pharos Atlantic Testnet SponsorRegistry
///         (0x6971878d08a820dcd2ac83a879752788ade4f6c5).
interface ISponsorRegistry {
    function lock() external payable;
    function lockFor(address payer) external payable;
    function withdraw(uint256 amount) external;
    function claim() external;
    function setMaxGasPrice(uint256 maxGasPrice) external;

    function lockedBalanceOf(address payer) external view returns (uint256);
    function withdrawalOf(address payer) external view returns (uint256 amount, uint256 unlockTime);
    function paused() external view returns (bool);
    function cfg() external view returns (address);
}
