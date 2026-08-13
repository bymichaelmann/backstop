// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title EvmV1DecoderHarness
/// @notice Thin wrapper that links the canonical `EvmV1Decoder` library from the Gluwa USC
///         contracts package, so tests can exercise the real decoding logic (via DELEGATECALL)
///         against fixture data. Backstop links the same library the same way.
import {EvmV1Decoder} from "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol";

contract EvmV1DecoderHarness {
    function decodeReceiptFields(bytes memory chunk)
        external
        pure
        returns (EvmV1Decoder.ReceiptFields memory)
    {
        return EvmV1Decoder.decodeReceiptFields(chunk);
    }

    function getLogsByEventSignature(EvmV1Decoder.ReceiptFields memory receipt, bytes32 eventSignature)
        external
        pure
        returns (EvmV1Decoder.LogEntry[] memory)
    {
        return EvmV1Decoder.getLogsByEventSignature(receipt, eventSignature);
    }
}
