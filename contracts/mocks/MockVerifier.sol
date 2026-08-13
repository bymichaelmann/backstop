// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title MockVerifier
/// @notice Test double for the `INativeQueryVerifier` precompile (0x…0FD2). Reproduces the
///         canonical Attestcoin verification scheme so deterministic tests can exercise the exact
///         call path Backstop uses against a real precompile:
///
///         - Keccak Merkle tree:  leaf  = keccak256(0x00 ‖ encodedTransaction)
///                                inner = keccak256(0x01 ‖ left ‖ right)
///         - LSB-first sibling path: bit i of the transaction index is 1 iff sibling i isLeft.
///         - The first continuity root must equal the transaction block's Merkle root.
///         - The continuity chain must terminate in a registered attestation anchor:
///           digest(n) = keccak256(uint64(n) ‖ root(n) ‖ digest(n-1)).
///
///         In tests the mock is injected at the precompile address via `hardhat_setCode`, so
///         Backstop talks to `0xFD2` exactly as it would on CC3.
/// @dev Owner-managed registries: supported chain keys, attestation anchors (height → digest and
///      digest → height). `failAll` forces every verification to revert (e.g. to simulate a
///      chain-side outage). This contract is for tests only — it is not deployed to CC3.
contract MockVerifier {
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

    event TransactionVerified(uint64 indexed chainKey, uint64 indexed height);

    address public owner;
    bool public failAll;

    /// @notice chainKey => supported
    mapping(uint64 => bool) public supportedChainKeys;
    /// @notice attestation anchor height => block digest
    mapping(uint64 => bytes32) public anchors;
    mapping(uint64 => bool) public hasAnchor;
    /// @notice block digest => height (reverse lookup for the continuity lower endpoint)
    mapping(bytes32 => uint64) public anchorHeightByDigest;

    modifier onlyOwner() {
        require(msg.sender == owner, "MockVerifier: not owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    // ------------------------------------------------------------------ admin

    function setOwner(address newOwner) external {
        if (owner != address(0)) {
            require(msg.sender == owner, "MockVerifier: not owner");
        }
        owner = newOwner;
    }

    function setFailAll(bool value) external onlyOwner {
        failAll = value;
    }

    function setSupportedChainKey(uint64 chainKey, bool supported) external onlyOwner {
        supportedChainKeys[chainKey] = supported;
    }

    /// @notice Register an attestation anchor: the digest attested at `height`.
    function setAnchor(uint64 height, bytes32 digest) external onlyOwner {
        anchors[height] = digest;
        hasAnchor[height] = true;
        anchorHeightByDigest[digest] = height;
    }

    // ------------------------------------------------------------- read-only

    function calculateTxIndex(MerkleProof calldata merkleProof) external pure returns (uint64) {
        uint64 index;
        uint256 n = merkleProof.siblings.length;
        for (uint256 i = 0; i < n; i++) {
            if (merkleProof.siblings[i].isLeft) {
                index |= uint64(1) << uint64(i);
            }
        }
        return index;
    }

    /// @notice Read-only verification (mirrors the precompile's `verify` view).
    function verify(
        uint64 chainKey,
        uint64 height,
        bytes calldata encodedTransaction,
        MerkleProof calldata merkleProof,
        ContinuityProof calldata continuityProof
    ) external view returns (bool) {
        _verify(chainKey, height, encodedTransaction, merkleProof, continuityProof);
        return true;
    }

    /// @notice State-changing verification; emits `TransactionVerified` on success.
    function verifyAndEmit(
        uint64 chainKey,
        uint64 height,
        bytes calldata encodedTransaction,
        MerkleProof calldata merkleProof,
        ContinuityProof calldata continuityProof
    ) external returns (bool) {
        _verify(chainKey, height, encodedTransaction, merkleProof, continuityProof);
        emit TransactionVerified(chainKey, height);
        return true;
    }

    // ------------------------------------------------------------------ core

    function _verify(
        uint64 chainKey,
        uint64 height,
        bytes calldata encodedTransaction,
        MerkleProof calldata merkleProof,
        ContinuityProof calldata continuityProof
    ) internal view {
        if (failAll) revert("MockVerifier: failAll");
        require(supportedChainKeys[chainKey], "MockVerifier: unsupported chain key");
        require(continuityProof.roots.length > 0, "MockVerifier: empty continuity roots");

        // 1. Recompute the Merkle root from the leaf (0x00 ‖ tx) and the LSB-first sibling path.
        bytes32 computed = keccak256(abi.encodePacked(uint8(0x00), encodedTransaction));
        uint256 n = merkleProof.siblings.length;
        for (uint256 i = 0; i < n; i++) {
            MerkleProofEntry memory s = merkleProof.siblings[i];
            computed = s.isLeft
                ? keccak256(abi.encodePacked(uint8(0x01), s.hash, computed))
                : keccak256(abi.encodePacked(uint8(0x01), computed, s.hash));
        }
        require(computed == merkleProof.root, "MockVerifier: bad merkle root");

        // 2. The transaction's block root must open the continuity chain.
        require(continuityProof.roots[0] == merkleProof.root, "MockVerifier: root not in continuity chain");

        // 3. The lower endpoint must be a known attested digest, and the claimed height must be
        //    the first block of the continuity chain.
        uint64 lowerHeight = anchorHeightByDigest[continuityProof.lowerEndpointDigest];
        require(hasAnchor[lowerHeight], "MockVerifier: unknown lower endpoint digest");
        require(height == lowerHeight + 1, "MockVerifier: height mismatch");

        // 4. Walk the continuity chain: digest(n) = keccak256(uint64(n) ‖ root(n) ‖ digest(n-1)).
        //    The final digest must match the attestation anchor at that height.
        bytes32 d = continuityProof.lowerEndpointDigest;
        uint256 m = continuityProof.roots.length;
        for (uint256 i = 0; i < m; i++) {
            d = keccak256(abi.encodePacked(uint64(lowerHeight + 1 + i), continuityProof.roots[i], d));
        }
        uint64 endHeight = lowerHeight + uint64(m);
        require(hasAnchor[endHeight] && anchors[endHeight] == d, "MockVerifier: continuity chain not anchored");
    }
}
