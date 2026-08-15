// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "./MockUSD.sol";

/// @title IBackstopFinalize
/// @notice The single Backstop surface the reentrancy mock calls back into.
interface IBackstopFinalize {
    function finalizeEvent(uint256 eventId) external;
}

/// @title MockReentrantPoolToken
/// @notice A pool-token double whose `transfer` can attempt a REENTRANT `finalizeEvent` on the
///         Backstop it is registered with. Used by the deterministic test that proves
///         `finalizeEvent` sets `finalized` BEFORE any transfer (CEI): when armed, the first
///         payout transfer re-enters finalizeEvent for the SAME event, which must revert
///         (`Backstop: already finalized`) and roll the whole distribution back. Test-only.
contract MockReentrantPoolToken is MockUSD {
    address public reenterTarget;
    uint256 public reenterEventId;
    bool public reenterEnabled;

    function setReenter(address target, uint256 eventId) external {
        reenterTarget = target;
        reenterEventId = eventId;
    }

    function setReenterEnabled(bool enabled) external {
        reenterEnabled = enabled;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        if (reenterEnabled && reenterTarget != address(0)) {
            IBackstopFinalize(reenterTarget).finalizeEvent(reenterEventId); // reverts if already finalized
        }
        return _transfer(msg.sender, to, amount);
    }
}
