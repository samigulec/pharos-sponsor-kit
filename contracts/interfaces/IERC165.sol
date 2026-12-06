// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IERC165
/// @notice Standard ERC-165 interface probed by Pharos SponsorRegistry before lock/lockFor deposits.
interface IERC165 {
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}
