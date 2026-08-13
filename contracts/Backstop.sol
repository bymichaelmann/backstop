// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {INativeQueryVerifier} from "./interfaces/INativeQueryVerifier.sol";
import {EvmV1Decoder} from "@gluwa/usc-contracts/contracts/decoding/EvmV1Decoder.sol";

/// @title MathLib
/// @notice Minimal fixed-point helpers. `mulDiv` is the standard 512-bit
///         `a*b/denominator` that never overflows and rounds down.
library MathLib {
    function mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                require(denominator > 0, "MathLib: div by zero");
                assembly {
                    result := div(prod0, denominator)
                }
                return result;
            }
            require(denominator > prod1, "MathLib: overflow");
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inverse = (3 * denominator) ^ 2;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            assembly {
                result := mul(prod0, inverse)
            }
        }
    }
}

/// @title Backstop
/// @notice Decentralized deposit insurance for DeFi lending markets.
///
/// # What this is
/// An underwriter pool on Creditcoin backs ONE curated lending market (an Aave v3 pool on an
/// attested source chain). When that market registers BAD DEBT on-chain (Aave v3 emits
/// `DeficitCreated(user, debtAsset, amountCreated)` — a liquidation recovered less collateral
/// than the debt), ANYONE submits the Attestcoin inclusion proof of that Ethereum transaction.
/// The BlockProver precompile (0x…0FD2) verifies the proof in-band, the contract decodes the
/// event from the receipt logs (EvmV1) and commits a payout from the underwriter pool to the
/// market's depositors — in the same transaction.
///
/// # No oracle, no committee, no vote
/// The ONLY external input is an Ethereum transaction proven by STARK-style inclusion +
/// continuity proofs against the Creditcoin attestation chain. There is no price feed at any
/// point: inception, premium, trigger, payout.
///
/// # Self-dealing is closed structurally
/// The borrower who caused the deficit (the `user` of `DeficitCreated`) can never be a
/// beneficiary. A depositor claims by proving — with a SECOND inclusion proof — that they
/// supplied the insured asset to the Aave pool BEFORE the deficit block (`Supply` log with
/// `onBehalfOf == claimant`, block height < deficit height).
///
/// # Snapshot model
/// Live aToken balances are not readable cross-chain, so the "who was a depositor at the
/// snapshot block" question is answered the only way that is provable end-to-end: each
/// claimant proves their individual `Supply` event that predates the deficit. Pro-rata shares
/// are computed against the total proven supply (fully on-chain, deterministic). Claimants
/// claim within a window; afterwards the remaining coverage is released back to the pool.
contract Backstop {
    using MathLib for uint256;

    // ==================================================================== constants

    /// @notice Attestcoin / USC block-prover precompile (CC3 testnet & mainnet).
    address public constant VERIFIER_ADDRESS = 0x0000000000000000000000000000000000000FD2;
    /// @notice Approximate blocks per year at 12s blocks.
    uint256 public constant BLOCKS_PER_YEAR = 2_102_400;
    /// @notice Upper bound on an underwriter's annual premium rate (10_000 bps = 100% APY).
    uint256 public constant MAX_PREMIUM_RATE_BPS = 10_000;
    /// @notice Event signature: `DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`.
    bytes32 public constant DEFICIT_CREATED_SIG =
        keccak256("DeficitCreated(address,address,uint256)");
    /// @notice Event signature: `Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)`.
    bytes32 public constant SUPPLY_SIG = keccak256("Supply(address,address,address,uint256,uint16)");

    // ==================================================================== state

    /// @notice Owner: registers source pools/markets, sets the claim window, pauses, sweeps.
    address public owner;

    /// @notice EvmV1Decoder library linked into the bytecode (DELEGATECALLed for receipt decoding).
    ///         On CC3 the pre-deployed decoder at 0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f is used.
    address public constant DECODER = 0x731c345d79Fb8BbDC541f9DF3b6317585F849F9f;

    /// @notice Pool token (the stablecoin underwriters deposit).
    address public poolToken;

    bool public paused;

    /// @notice Claim window in blocks; after it closes, anyone can trigger the final distribution.
    uint256 public claimWindowBlocks;

    /// @notice Source Aave pool per source chain key (the emitter we accept events from).
    mapping(uint64 => address) public sourcePools;

    struct Market {
        bool registered;
        uint64 chainKey;
        address sourcePool;
        uint256 capacity; // total underwriter principal
        uint256 committed; // Σ coveredAmount over open (non-finalized) events
        uint256 losses; // Σ paid out to claimants (permanent)
        uint256 reserve; // Σ (coveredAmount - claimedAmount) over open events
    }

    /// @notice debtAsset => market (the market key is the insured asset).
    mapping(address => Market) public markets;

    struct CoverageEvent {
        uint64 chainKey;
        uint64 height; // snapshot block: the deficit transaction's block
        uint64 txIndex;
        address debtAsset;
        address deficitUser; // the borrower — structurally barred from claiming
        uint256 amountCreated; // the deficit amount reported by Aave
        uint256 coveredAmount; // what Backstop committed (capped by available coverage)
        uint256 claimedAmount; // distributed so far
        uint256 totalProvenSupply; // Σ registered supplier amounts (frozen at finalize)
        uint256 expiryBlock;
        bool finalized;
        address[] claimants; // registered claimants (for the finalize sweep)
        // claimant => registered proven supply
        mapping(address => uint256) claimantSupply;
    }

    /// @notice Coverage events, id = index in this array.
    CoverageEvent[] public events;

    struct Underwriter {
        uint256 principal;
        uint256 premiumRateBps;
        uint256 lastUpdateBlock;
        uint256 premiumAccrued;
    }

    /// @notice underwriter => debtAsset => position.
    mapping(address => mapping(address => Underwriter)) public underwriters;

    /// @notice Replay protection for proven deficit queries: keccak(chainKey, height, txIndex).
    mapping(bytes32 => bool) public processedQueries;

    /// @notice Replay protection for claims: keccak(eventId, chainKey, height, txIndex, claimant).
    mapping(bytes32 => bool) public processedClaims;

    // ==================================================================== events

    event DeficitProven(
        uint256 indexed eventId,
        uint64 chainKey,
        uint64 height,
        uint64 txIndex,
        address indexed debtAsset,
        address indexed deficitUser,
        uint256 amountCreated,
        uint256 coveredAmount
    );
    event ClaimProcessed(
        uint256 indexed eventId,
        address indexed claimant,
        uint256 supplyAmount,
        uint256 payoutAmount
    );
    event SupplyProven(uint256 indexed eventId, address indexed claimant, uint256 supplyAmount);
    event EventFinalized(uint256 indexed eventId, uint256 releasedAmount);
    event MarketRegistered(address indexed debtAsset, uint64 chainKey, address sourcePool);
    event MarketDeregistered(address indexed debtAsset);
    event SourcePoolSet(uint64 indexed chainKey, address sourcePool);
    event Underwritten(address indexed underwriter, address indexed debtAsset, uint256 amount);
    event UnderwritingWithdrawn(address indexed underwriter, address indexed debtAsset, uint256 amount);
    event PremiumRateSet(address indexed underwriter, address indexed debtAsset, uint256 rateBps);
    event PremiumsWithdrawn(address indexed underwriter, address indexed debtAsset, uint256 amount);
    event Paused(address account);
    event Unpaused(address account);
    event ClaimWindowSet(uint256 window);
    event Swept(address token, address to, uint256 amount);

    // ==================================================================== modifiers

    modifier onlyOwner() {
        require(msg.sender == owner, "Backstop: not owner");
        _;
    }

    modifier whenNotPaused() {
        require(!paused, "Backstop: paused");
        _;
    }

    // ==================================================================== constructor

    constructor(address poolToken_) {
        require(poolToken_ != address(0), "Backstop: zero pool token");
        owner = msg.sender;
        poolToken = poolToken_;
        claimWindowBlocks = 1_296_000; // ~180 days at 12s blocks
    }

    // ==================================================================== owner admin

    function setOwner(address newOwner) external onlyOwner {
        owner = newOwner;
    }

    function setClaimWindowBlocks(uint256 window) external onlyOwner {
        claimWindowBlocks = window;
        emit ClaimWindowSet(window);
    }

    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @notice Register (or re-point) the source Aave pool for a source chain key.
    function setSourcePool(uint64 chainKey, address pool) external onlyOwner {
        sourcePools[chainKey] = pool;
        emit SourcePoolSet(chainKey, pool);
    }

    /// @notice Register an insurable market keyed by its debt asset.
    function registerMarket(address debtAsset, uint64 chainKey, address sourcePool_) external onlyOwner {
        require(debtAsset != address(0), "Backstop: zero debtAsset");
        require(sourcePool_ != address(0), "Backstop: zero pool");
        markets[debtAsset] = Market({registered: true, chainKey: chainKey, sourcePool: sourcePool_, capacity: 0, committed: 0, losses: 0, reserve: 0});
        emit MarketRegistered(debtAsset, chainKey, sourcePool_);
    }

    function deregisterMarket(address debtAsset) external onlyOwner {
        require(markets[debtAsset].registered, "Backstop: not registered");
        markets[debtAsset].registered = false;
        emit MarketDeregistered(debtAsset);
    }

    /// @notice Rescue mis-sent tokens (owner only). The pool token itself can be swept only up to
    ///         the amount that is neither reserved for open coverage nor owed to underwriters.
    function sweep(address token, address to, uint256 amount) external onlyOwner {
        require(to != address(0), "Backstop: zero to");
        if (token == poolToken) {
            uint256 available = IERC20Minimal(poolToken).balanceOf(address(this)) - _totalReserve();
            require(amount <= available, "Backstop: sweep would break coverage");
        }
        IERC20Minimal(token).transfer(to, amount);
        emit Swept(token, to, amount);
    }

    // ==================================================================== underwriters

    /// @notice Deposit capacity into a market. Premiums accrue linearly per block on principal.
    function underwrite(address debtAsset, uint256 amount) external whenNotPaused {
        require(amount > 0, "Backstop: zero amount");
        Market storage m = _requireMarket(debtAsset);
        _accrue(msg.sender, debtAsset);
        Underwriter storage u = underwriters[msg.sender][debtAsset];
        u.principal += amount;
        m.capacity += amount;
        require(IERC20Minimal(poolToken).transferFrom(msg.sender, address(this), amount), "Backstop: transfer failed");
        emit Underwritten(msg.sender, debtAsset, amount);
    }

    /// @notice Set the annual premium rate (bps) for the caller's own capacity in a market.
    function setPremiumRate(address debtAsset, uint256 rateBps) external {
        require(markets[debtAsset].registered, "Backstop: not registered");
        require(rateBps <= MAX_PREMIUM_RATE_BPS, "Backstop: rate too high");
        _accrue(msg.sender, debtAsset);
        underwriters[msg.sender][debtAsset].premiumRateBps = rateBps;
        emit PremiumRateSet(msg.sender, debtAsset, rateBps);
    }

    /// @notice Withdraw accrued premiums (claims and open coverage have priority over the pool
    ///         balance, enforced by the reserve check).
    function withdrawPremiums(address debtAsset) external whenNotPaused {
        _accrue(msg.sender, debtAsset);
        Underwriter storage u = underwriters[msg.sender][debtAsset];
        uint256 amount = u.premiumAccrued;
        require(amount > 0, "Backstop: nothing accrued");
        _checkLiquidity(amount);
        u.premiumAccrued = 0;
        require(IERC20Minimal(poolToken).transfer(msg.sender, amount), "Backstop: transfer failed");
        emit PremiumsWithdrawn(msg.sender, debtAsset, amount);
    }

    /// @notice Withdraw unexposed principal. Capacity backing open coverage (or already lost to
    ///         claims) is not withdrawable until events finalize.
    function withdrawUnderwriting(address debtAsset, uint256 amount) external whenNotPaused {
        require(amount > 0, "Backstop: zero amount");
        Market storage m = _requireMarket(debtAsset);
        _accrue(msg.sender, debtAsset);
        Underwriter storage u = underwriters[msg.sender][debtAsset];
        uint256 free = _freePrincipal(u.principal, m);
        require(amount <= free, "Backstop: principal is exposed");
        _checkLiquidity(amount);
        u.principal -= amount;
        m.capacity -= amount;
        require(IERC20Minimal(poolToken).transfer(msg.sender, amount), "Backstop: transfer failed");
        emit UnderwritingWithdrawn(msg.sender, debtAsset, amount);
    }

    // ==================================================================== deficit proof & payout

    /// @notice Submit the Attestcoin inclusion proof of an Ethereum transaction that emitted
    ///         `DeficitCreated` from the registered source pool, and commit a payout from the
    ///         underwriter pool. Anyone can call this; the blockchain testifies, the contract pays.
    function submitDeficitProof(
        uint64 chainKey,
        uint64 blockHeight,
        bytes calldata encodedTransaction,
        bytes32 merkleRoot,
        ProofSibling[] calldata siblings,
        bytes32 lowerEndpointDigest,
        bytes32[] calldata continuityRoots
    ) external whenNotPaused {
        address sourcePool = sourcePools[chainKey];
        require(sourcePool != address(0), "Backstop: unknown source chain");

        uint64 txIndex = _verifyTx(chainKey, blockHeight, encodedTransaction, merkleRoot, siblings, lowerEndpointDigest, continuityRoots);

        bytes32 queryKey = keccak256(abi.encode(chainKey, blockHeight, txIndex));
        require(!processedQueries[queryKey], "Backstop: already processed");
        processedQueries[queryKey] = true;

        EvmV1Decoder.ReceiptFields memory receipt = _decodeReceipt(encodedTransaction);
        EvmV1Decoder.LogEntry[] memory logs = EvmV1Decoder.getLogsByEventSignature(receipt, DEFICIT_CREATED_SIG);
        require(logs.length > 0, "Backstop: no DeficitCreated event");

        for (uint256 i = 0; i < logs.length; i++) {
            EvmV1Decoder.LogEntry memory log = logs[i];
            require(log.address_ == sourcePool, "Backstop: wrong emitter");
            require(log.topics.length >= 3, "Backstop: malformed event");
            address deficitUser = address(uint160(uint256(log.topics[1])));
            address debtAsset = address(uint160(uint256(log.topics[2])));
            uint256 amountCreated = abi.decode(log.data, (uint256));
            require(amountCreated > 0, "Backstop: zero deficit");

            Market storage m = _requireMarket(debtAsset);
            require(m.chainKey == chainKey, "Backstop: market on wrong chain");
            require(m.sourcePool == sourcePool, "Backstop: market pool mismatch");

            uint256 coveredAmount = amountCreated < _availableCoverage(m) ? amountCreated : _availableCoverage(m);
            require(coveredAmount > 0, "Backstop: no coverage available");

            uint256 eventId = events.length;
            CoverageEvent storage ev = events.push();
            ev.chainKey = chainKey;
            ev.height = blockHeight;
            ev.txIndex = txIndex;
            ev.debtAsset = debtAsset;
            ev.deficitUser = deficitUser;
            ev.amountCreated = amountCreated;
            ev.coveredAmount = coveredAmount;
            ev.expiryBlock = block.number + claimWindowBlocks;

            m.committed += coveredAmount;
            m.reserve += coveredAmount;

            emit DeficitProven(eventId, chainKey, blockHeight, txIndex, debtAsset, deficitUser, amountCreated, coveredAmount);
        }
    }

    // ==================================================================== claims

    /// @notice Prove (with a second inclusion proof) that `msg.sender` supplied the insured asset
    ///         to the Aave pool before the deficit block, and register their pro-rata claim.
    ///         Registration is only possible inside the claim window. Once the window closes,
    ///         `finalizeEvent` distributes each registered claimant's exact share
    ///         (supply / total proven supply × covered amount) in one deterministic sweep — the
    ///         denominator is frozen, so nobody can game the order of claims.
    function claim(
        uint256 eventId,
        uint64 chainKey,
        uint64 blockHeight,
        bytes calldata encodedTransaction,
        bytes32 merkleRoot,
        ProofSibling[] calldata siblings,
        bytes32 lowerEndpointDigest,
        bytes32[] calldata continuityRoots
    ) external whenNotPaused {
        CoverageEvent storage ev = events[eventId];
        require(!ev.finalized, "Backstop: event finalized");
        require(block.number <= ev.expiryBlock, "Backstop: claim window closed");
        require(ev.chainKey == chainKey, "Backstop: wrong chain");
        require(blockHeight < ev.height, "Backstop: supply must predate deficit");

        // Self-dealing is closed structurally: the borrower who caused the deficit can never claim.
        require(msg.sender != ev.deficitUser, "Backstop: deficit user cannot claim");

        uint64 txIndex = _verifyTx(chainKey, blockHeight, encodedTransaction, merkleRoot, siblings, lowerEndpointDigest, continuityRoots);

        bytes32 claimKey = keccak256(abi.encode(eventId, chainKey, blockHeight, txIndex, msg.sender));
        require(!processedClaims[claimKey], "Backstop: claim already processed");
        processedClaims[claimKey] = true;

        Market storage m = _requireMarket(ev.debtAsset);
        uint256 supplyAmount = _findSupplyAmount(m.sourcePool, ev.debtAsset, encodedTransaction);

        if (ev.claimantSupply[msg.sender] == 0) {
            ev.claimants.push(msg.sender);
        }
        ev.claimantSupply[msg.sender] += supplyAmount;
        ev.totalProvenSupply += supplyAmount;

        emit SupplyProven(eventId, msg.sender, supplyAmount);
    }

    /// @notice After the claim window, distribute every registered claimant's pro-rata share and
    ///         release any unclaimed remainder back to the pool. Anyone can call — payouts are
    ///         deterministic (frozen denominator) and the release only reduces the reserve.
    function finalizeEvent(uint256 eventId) external {
        CoverageEvent storage ev = events[eventId];
        require(!ev.finalized, "Backstop: already finalized");
        require(block.number > ev.expiryBlock, "Backstop: window still open");
        Market storage m = _requireMarket(ev.debtAsset);

        uint256 total = ev.totalProvenSupply;
        uint256 distributed;
        if (total > 0) {
            uint256 n = ev.claimants.length;
            for (uint256 i = 0; i < n; i++) {
                address claimant = ev.claimants[i];
                uint256 s = ev.claimantSupply[claimant];
                if (s == 0) continue;
                uint256 payout = ev.coveredAmount.mulDiv(s, total);
                if (payout == 0) continue;
                ev.claimedAmount += payout;
                m.losses += payout;
                distributed += payout;
                require(IERC20Minimal(poolToken).transfer(claimant, payout), "Backstop: transfer failed");
                emit ClaimProcessed(eventId, claimant, s, payout);
            }
        }

        uint256 released = ev.coveredAmount - distributed;
        ev.finalized = true;
        m.committed -= ev.coveredAmount;
        m.reserve -= ev.coveredAmount;
        emit EventFinalized(eventId, released);
    }

    // ==================================================================== views

    function eventCount() external view returns (uint256) {
        return events.length;
    }

    function coverageEvent(uint256 eventId) external view returns (CoverageEventView memory) {
        CoverageEvent storage ev = events[eventId];
        return CoverageEventView({
            chainKey: ev.chainKey,
            height: ev.height,
            txIndex: ev.txIndex,
            debtAsset: ev.debtAsset,
            deficitUser: ev.deficitUser,
            amountCreated: ev.amountCreated,
            coveredAmount: ev.coveredAmount,
            claimedAmount: ev.claimedAmount,
            totalProvenSupply: ev.totalProvenSupply,
            expiryBlock: ev.expiryBlock,
            finalized: ev.finalized
        });
    }

    function getMarket(address debtAsset) external view returns (MarketView memory) {
        Market storage m = markets[debtAsset];
        return MarketView({
            registered: m.registered,
            chainKey: m.chainKey,
            sourcePool: m.sourcePool,
            capacity: m.capacity,
            committed: m.committed,
            losses: m.losses,
            reserve: m.reserve
        });
    }

    function getUnderwriter(address who, address debtAsset) external view returns (UnderwriterView memory) {
        Underwriter storage u = underwriters[who][debtAsset];
        return UnderwriterView({
            principal: u.principal,
            premiumRateBps: u.premiumRateBps,
            lastUpdateBlock: u.lastUpdateBlock,
            premiumAccrued: u.premiumAccrued
        });
    }

    function availableCoverage(address debtAsset) external view returns (uint256) {
        return _availableCoverage(markets[debtAsset]);
    }

    /// @notice Claimant's proven supply for an event (view).
    function claimantSupplyOf(uint256 eventId, address claimant) external view returns (uint256) {
        return events[eventId].claimantSupply[claimant];
    }

    function totalReserve() external view returns (uint256) {
        return _totalReserve();
    }

    // ==================================================================== internals

    struct CoverageEventView {
        uint64 chainKey;
        uint64 height;
        uint64 txIndex;
        address debtAsset;
        address deficitUser;
        uint256 amountCreated;
        uint256 coveredAmount;
        uint256 claimedAmount;
        uint256 totalProvenSupply;
        uint256 expiryBlock;
        bool finalized;
    }

    struct MarketView {
        bool registered;
        uint64 chainKey;
        address sourcePool;
        uint256 capacity;
        uint256 committed;
        uint256 losses;
        uint256 reserve;
    }

    struct UnderwriterView {
        uint256 principal;
        uint256 premiumRateBps;
        uint256 lastUpdateBlock;
        uint256 premiumAccrued;
    }

    struct ProofSibling {
        bytes32 hash;
        bool isLeft;
    }

    function _toSiblings(ProofSibling[] calldata siblings)
        internal
        pure
        returns (INativeQueryVerifier.MerkleProofEntry[] memory out)
    {
        out = new INativeQueryVerifier.MerkleProofEntry[](siblings.length);
        for (uint256 i = 0; i < siblings.length; i++) {
            out[i] = INativeQueryVerifier.MerkleProofEntry({hash: siblings[i].hash, isLeft: siblings[i].isLeft});
        }
    }

    function _verifyTx(
        uint64 chainKey,
        uint64 blockHeight,
        bytes calldata encodedTransaction,
        bytes32 merkleRoot,
        ProofSibling[] calldata siblings,
        bytes32 lowerEndpointDigest,
        bytes32[] calldata continuityRoots
    ) internal returns (uint64 txIndex) {
        INativeQueryVerifier verifier = INativeQueryVerifier(VERIFIER_ADDRESS);
        INativeQueryVerifier.MerkleProof memory merkleProof = INativeQueryVerifier.MerkleProof({
            root: merkleRoot,
            siblings: _toSiblings(siblings)
        });
        INativeQueryVerifier.ContinuityProof memory continuityProof = INativeQueryVerifier.ContinuityProof({
            lowerEndpointDigest: lowerEndpointDigest,
            roots: continuityRoots
        });
        bool ok = verifier.verifyAndEmit(chainKey, blockHeight, encodedTransaction, merkleProof, continuityProof);
        require(ok, "Backstop: proof rejected");
        return verifier.calculateTxIndex(merkleProof);
    }

    function _decodeReceipt(bytes calldata encodedTransaction) internal view returns (EvmV1Decoder.ReceiptFields memory) {
        EvmV1Decoder.ReceiptFields memory receipt = EvmV1Decoder.decodeReceiptFields(encodedTransaction);
        require(receipt.receiptStatus == 1, "Backstop: receipt failed");
        return receipt;
    }

    /// @notice Extract the claimant's own supply amount for the insured asset from a Supply-proof
    ///         receipt. topics[1] = reserve, topics[2] = onBehalfOf, topics[3] = referralCode;
    ///         data = abi.encode(address user, uint256 amount).
    function _findSupplyAmount(
        address sourcePool,
        address debtAsset,
        bytes calldata encodedTransaction
    ) internal view returns (uint256 supplyAmount) {
        EvmV1Decoder.ReceiptFields memory receipt = _decodeReceipt(encodedTransaction);
        EvmV1Decoder.LogEntry[] memory logs = EvmV1Decoder.getLogsByEventSignature(receipt, SUPPLY_SIG);
        require(logs.length > 0, "Backstop: no Supply event");
        bool found;
        for (uint256 i = 0; i < logs.length; i++) {
            EvmV1Decoder.LogEntry memory log = logs[i];
            if (log.address_ != sourcePool) continue;
            if (log.topics.length < 3) continue;
            address reserve = address(uint160(uint256(log.topics[1])));
            address onBehalfOf = address(uint160(uint256(log.topics[2])));
            if (reserve != debtAsset) continue;
            if (onBehalfOf != msg.sender) continue;
            (, uint256 amount) = abi.decode(log.data, (address, uint256));
            require(amount > 0, "Backstop: zero supply");
            supplyAmount = amount;
            found = true;
            break;
        }
        require(found, "Backstop: no matching supply");
    }

    function _requireMarket(address debtAsset) internal view returns (Market storage) {
        Market storage m = markets[debtAsset];
        require(m.registered, "Backstop: market not registered");
        return m;
    }

    /// @notice Coverage the pool can still commit to: capacity minus open commitments, bounded by
    ///         the liquidity actually in the pool (claims must always be payable).
    function _availableCoverage(Market storage m) internal view returns (uint256) {
        uint256 byCapacity = m.capacity - m.committed;
        uint256 byLiquidity = IERC20Minimal(poolToken).balanceOf(address(this)) - _totalReserve();
        return byCapacity < byLiquidity ? byCapacity : byLiquidity;
    }

    /// @notice Σ over open events of (coveredAmount - claimedAmount).
    function _totalReserve() internal view returns (uint256 reserve) {
        uint256 n = events.length;
        for (uint256 i = 0; i < n; i++) {
            CoverageEvent storage ev = events[i];
            if (!ev.finalized) reserve += ev.coveredAmount - ev.claimedAmount;
        }
    }

    function _checkLiquidity(uint256 amount) internal view {
        require(IERC20Minimal(poolToken).balanceOf(address(this)) - _totalReserve() >= amount, "Backstop: pool illiquid");
    }

    /// @notice Principal not backing open coverage or already-lost claims.
    function _freePrincipal(uint256 principal, Market storage m) internal view returns (uint256) {
        uint256 exposure = m.losses + m.reserve;
        if (exposure == 0) return principal;
        uint256 share = principal.mulDiv(exposure, m.capacity);
        return share >= principal ? 0 : principal - share;
    }

    /// @notice Per-block linear premium accrual on the underwriter's principal at their rate.
    function _accrue(address underwriter, address debtAsset) internal {
        Underwriter storage u = underwriters[underwriter][debtAsset];
        uint256 current = block.number;
        if (u.lastUpdateBlock == 0) {
            u.lastUpdateBlock = current;
            return;
        }
        if (u.principal == 0 || u.premiumRateBps == 0 || current <= u.lastUpdateBlock) {
            u.lastUpdateBlock = current;
            return;
        }
        uint256 dt = current - u.lastUpdateBlock;
        // overflow-safe: mulDiv(principal, rateBps*dt, BLOCKS_PER_YEAR*10_000)
        u.premiumAccrued += u.principal.mulDiv(u.premiumRateBps * dt, BLOCKS_PER_YEAR * 10_000);
        u.lastUpdateBlock = current;
    }
}

/// @title IERC20Minimal
/// @notice The small ERC20 surface Backstop needs (pool token + rescue sweeps).
interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}
