// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title INativeQueryVerifier
/// @notice Block-prover precompile at `0x…0FD2` on Creditcoin: native verification of a
///         transaction's inclusion in a finalized block of an attested source chain, via a
///         Keccak Merkle proof plus a continuity chain of block digests.
/// @dev Vendored from the canonical `precompiles/metadata/sol/block_prover.sol` interface used by
///      the Attestcoin / USC ecosystem. Struct layouts and selector bytes are kept identical so
///      the contract can call the real precompile on CC3 without modification.
interface INativeQueryVerifier {
    struct MerkleProofEntry {
        bytes32 hash;
        bool isLeft;
    }

    struct MerkleProof {
        bytes32 root;
        MerkleProofEntry[] siblings;
    }

    struct ContinuityProof {
        bytes32 lowerEndpointDigest;
        bytes32[] roots;
    }

    /// @notice Verify a transaction's inclusion in a finalized block (read-only, no event).
    ///         Reverts on failure, returns true on success.
    function verify(
        uint64 chainKey,
        uint64 height,
        bytes calldata encodedTransaction,
        MerkleProof calldata merkleProof,
        ContinuityProof calldata continuityProof
    ) external view returns (bool);

    /// @notice Verify a transaction's inclusion and emit `TransactionVerified` (state-changing).
    ///         Reverts on failure, returns true on success. This is the entry point used by
    ///         contracts that need the verification to be an on-chain, replayable fact.
    function verifyAndEmit(
        uint64 chainKey,
        uint64 height,
        bytes calldata encodedTransaction,
        MerkleProof calldata merkleProof,
        ContinuityProof calldata continuityProof
    ) external returns (bool);

    /// @notice Recover the transaction index from a Merkle proof (LSB-first sibling path).
    function calculateTxIndex(MerkleProof calldata merkleProof) external view returns (uint64);
}

/// @notice Helper for the Native Query Verifier precompile.
library NativeQueryVerifierLib {
    address constant PRECOMPILE_ADDRESS = 0x0000000000000000000000000000000000000FD2;

    function getVerifier() internal pure returns (INativeQueryVerifier) {
        return INativeQueryVerifier(PRECOMPILE_ADDRESS);
    }
}
