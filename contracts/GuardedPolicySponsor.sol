// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC165} from "./interfaces/IERC165.sol";
import {ISponsor, PaymentContext, Call} from "./interfaces/ISponsor.sol";
import {ISponsorRegistry} from "./interfaces/ISponsorRegistry.sol";

/// @title GuardedPolicySponsor
/// @notice Spec-compliant Pharos 0x53 contract payer implementing both ISponsor (0x1e0cf379)
///         and IERC165 (0x01ffc9a7) with defense-in-depth quota protection:
///         - Target contract + 4-byte function selector allowlist
///         - Per-call gas limit and maxFeePerGas caps
///         - Optional disallow of nonzero msg.value transfers
///         - Per-sender fixed sponsorship quota and optional cooldown
///         - Optional off-chain authorization voucher bound to ctx.sender (prevents Account C spoofing Account A)
///         - Atomic check-then-decrement so rejected requests never consume legitimate quotas
contract GuardedPolicySponsor is ISponsor, IERC165 {
    bytes4 public constant INTERFACE_ID_ERC165 = 0x01ffc9a7;
    bytes4 public constant INTERFACE_ID_ISPONSOR = 0x1e0cf379;

    address public owner;
    ISponsorRegistry public immutable registry;

    uint64 public maxGasLimit;
    uint256 public maxFeePerGasCap;
    uint64 public cooldownSeconds;
    bool public allowNonZeroValue;
    bool public paused;

    /// @notice If non-zero, payerData MUST contain an off-chain voucher signed by voucherSigner
    ///         binding (chainId, address(this), ctx.sender, ctx.nonce, call.to, selector, deadline).
    address public voucherSigner;

    /// @notice Allowed (target => selector => enabled)
    mapping(address => mapping(bytes4 => bool)) public allowedSelector;

    /// @notice Fixed remaining sponsorship slots per sender
    mapping(address => uint256) public quotaOf;

    /// @notice Total sponsorships approved per sender
    mapping(address => uint256) public usedCountOf;

    /// @notice Last sponsored timestamp per sender
    mapping(address => uint64) public lastSponsoredAt;

    event SponsorshipApproved(
        address indexed sender,
        address indexed target,
        bytes4 indexed selector,
        uint64 nonce,
        uint64 gasLimit,
        uint256 remainingQuota
    );

    event QuotaUpdated(address indexed account, uint256 newQuota);
    event SelectorPolicyUpdated(address indexed target, bytes4 indexed selector, bool allowed);
    event PolicyLimitsUpdated(uint64 maxGasLimit, uint256 maxFeePerGasCap, uint64 cooldownSeconds, bool allowNonZeroValue);
    event VoucherSignerUpdated(address indexed signer);
    event PausedSet(bool paused);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address registry_,
        uint64 maxGasLimit_,
        uint256 maxFeePerGasCap_,
        uint64 cooldownSeconds_,
        bool allowNonZeroValue_
    ) {
        if (registry_ == address(0)) revert ZeroAddress();
        owner = msg.sender;
        registry = ISponsorRegistry(registry_);
        maxGasLimit = maxGasLimit_;
        maxFeePerGasCap = maxFeePerGasCap_;
        cooldownSeconds = cooldownSeconds_;
        allowNonZeroValue = allowNonZeroValue_;
    }

    /// @inheritdoc IERC165
    /// @dev Designed to execute well under the 30,000-gas STATICCALL probe limit in SponsorRegistry.
    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return interfaceId == INTERFACE_ID_ERC165 || interfaceId == INTERFACE_ID_ISPONSOR;
    }

    /// @inheritdoc ISponsor
    /// @dev Returns canonical bool (true/false) without reverting on policy rejection,
    ///      and only mutates quota/cooldown state after EVERY guard passes.
    function willPay(PaymentContext calldata ctx) external override returns (bool willing) {
        if (paused) return false;
        if (ctx.chainId != block.chainid) return false;
        if (ctx.sender == address(0)) return false;

        // Per Pharos 0x53 spec, msg.sender in protocol authorization equals ctx.sender.
        // Enforcing msg.sender == ctx.sender also prevents spoofing via direct calls.
        if (msg.sender != ctx.sender) return false;

        // Exactly one call is expected for a 0x53 sponsored transaction
        if (ctx.calls.length != 1) return false;
        Call calldata c = ctx.calls[0];

        // Disallow contract creation (to == address(0))
        if (c.to == address(0)) return false;

        // Disallow unauthorized value transfers
        if (!allowNonZeroValue && c.value != 0) return false;

        // Must carry at least a 4-byte function selector
        if (c.data.length < 4) return false;
        bytes4 selector = bytes4(c.data[:4]);
        if (!allowedSelector[c.to][selector]) return false;

        // Gas and fee bounds
        if (maxGasLimit > 0 && ctx.gasLimit > maxGasLimit) return false;
        if (maxFeePerGasCap > 0 && ctx.maxFeePerGas > maxFeePerGasCap) return false;

        // Sender quota check (strictly isolated to ctx.sender, never derived from payerData)
        uint256 remaining = quotaOf[ctx.sender];
        if (remaining == 0) return false;

        // Optional cooldown check
        if (cooldownSeconds > 0) {
            uint64 lastTs = lastSponsoredAt[ctx.sender];
            if (lastTs != 0 && block.timestamp < uint256(lastTs) + uint256(cooldownSeconds)) {
                return false;
            }
        }

        // Optional off-chain voucher check (bound to ctx.sender so Account C cannot replay Account A's voucher)
        if (voucherSigner != address(0)) {
            if (!_verifyVoucher(ctx, c.to, selector)) {
                return false;
            }
        }

        // All checks passed: commit quota decrement & accounting
        unchecked {
            quotaOf[ctx.sender] = remaining - 1;
            usedCountOf[ctx.sender] += 1;
        }
        lastSponsoredAt[ctx.sender] = uint64(block.timestamp);

        emit SponsorshipApproved(ctx.sender, c.to, selector, ctx.nonce, ctx.gasLimit, remaining - 1);
        return true;
    }

    /// @notice Dry-run policy evaluation returning structured reason code without mutating state.
    function previewWillPay(PaymentContext calldata ctx)
        external
        view
        returns (bool allowed, string memory reason)
    {
        if (paused) return (false, "SPONSOR_PAUSED");
        if (ctx.chainId != block.chainid) return (false, "CHAIN_ID_MISMATCH");
        if (ctx.sender == address(0)) return (false, "ZERO_SENDER");
        if (ctx.calls.length != 1) return (false, "INVALID_CALL_COUNT");

        Call calldata c = ctx.calls[0];
        if (c.to == address(0)) return (false, "CONTRACT_CREATION_BLOCKED");
        if (!allowNonZeroValue && c.value != 0) return (false, "NONZERO_VALUE_BLOCKED");
        if (c.data.length < 4) return (false, "MISSING_SELECTOR");

        bytes4 selector = bytes4(c.data[:4]);
        if (!allowedSelector[c.to][selector]) return (false, "TARGET_OR_SELECTOR_NOT_ALLOWED");
        if (maxGasLimit > 0 && ctx.gasLimit > maxGasLimit) return (false, "GAS_LIMIT_EXCEEDS_CAP");
        if (maxFeePerGasCap > 0 && ctx.maxFeePerGas > maxFeePerGasCap) return (false, "MAX_FEE_EXCEEDS_CAP");
        if (quotaOf[ctx.sender] == 0) return (false, "QUOTA_EXHAUSTED");

        if (cooldownSeconds > 0) {
            uint64 lastTs = lastSponsoredAt[ctx.sender];
            if (lastTs != 0 && block.timestamp < uint256(lastTs) + uint256(cooldownSeconds)) {
                return (false, "COOLDOWN_ACTIVE");
            }
        }

        if (voucherSigner != address(0) && !_verifyVoucher(ctx, c.to, selector)) {
            return (false, "INVALID_OR_MISMATCHED_VOUCHER");
        }

        return (true, "OK");
    }

    function _verifyVoucher(
        PaymentContext calldata ctx,
        address target,
        bytes4 selector
    ) internal view returns (bool) {
        // Expected payerData: abi.encode(uint64 deadline, bytes signature[65])
        if (ctx.payerData.length < 160) return false;
        (uint64 deadline, bytes memory sig) = abi.decode(ctx.payerData, (uint64, bytes));
        if (block.timestamp > deadline) return false;
        if (sig.length != 65) return false;

        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19Ethereum Signed Message:\n32",
                keccak256(
                    abi.encode(
                        ctx.chainId,
                        address(this),
                        ctx.sender,
                        ctx.nonce,
                        target,
                        selector,
                        deadline
                    )
                )
            )
        );

        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return false;
        // Enforce EIP-2 low-s malleability check
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            return false;
        }

        address recovered = ecrecover(digest, v, r, s);
        return recovered != address(0) && recovered == voucherSigner;
    }

    // --- Admin & Registry Vault Management ---

    function setQuota(address account, uint256 newQuota) external onlyOwner {
        quotaOf[account] = newQuota;
        emit QuotaUpdated(account, newQuota);
    }

    function setAllowedSelector(address target, bytes4 selector, bool allowed) external onlyOwner {
        allowedSelector[target][selector] = allowed;
        emit SelectorPolicyUpdated(target, selector, allowed);
    }

    function setPolicyLimits(
        uint64 maxGasLimit_,
        uint256 maxFeePerGasCap_,
        uint64 cooldownSeconds_,
        bool allowNonZeroValue_
    ) external onlyOwner {
        maxGasLimit = maxGasLimit_;
        maxFeePerGasCap = maxFeePerGasCap_;
        cooldownSeconds = cooldownSeconds_;
        allowNonZeroValue = allowNonZeroValue_;
        emit PolicyLimitsUpdated(maxGasLimit_, maxFeePerGasCap_, cooldownSeconds_, allowNonZeroValue_);
    }

    function setVoucherSigner(address signer_) external onlyOwner {
        voucherSigner = signer_;
        emit VoucherSignerUpdated(signer_);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function fundAndLock() external payable onlyOwner {
        registry.lock{value: msg.value}();
    }

    function setRegistryMaxGasPrice(uint256 maxGasPrice) external onlyOwner {
        registry.setMaxGasPrice(maxGasPrice);
    }

    function requestWithdraw(uint256 amount) external onlyOwner {
        registry.withdraw(amount);
    }

    function claimWithdraw(address payable to) external onlyOwner {
        registry.claim();
        (bool ok, ) = to.call{value: address(this).balance}("");
        require(ok, "TRANSFER_FAILED");
    }

    function lockedBalance() external view returns (uint256) {
        return registry.lockedBalanceOf(address(this));
    }

    receive() external payable {}
}
