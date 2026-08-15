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
/// market's depositors.
///
/// # Claim model: Attested Surrender Receipts (Approach I)
/// Depositors deposit through an immutable `InsuredVault` on the source chain that supplies to
/// Aave and mints a NON-TRANSFERABLE receipt. To claim, the depositor *surrenders* the
/// receipt — the vault burns it irreversibly and emits `PositionSurrendered`. Backstop pays
/// only against an Attestcoin proof of that surrender (see `claimSurrender`).
///
/// Why not claim-by-`Supply`-event? The Attestcoin precompile proves transaction inclusion, not
/// account state — a past `Supply` event proves a *flow*, not a *balance at the deficit block*,
/// and was exploitable by exited/flash/recycled positions. A burned/withdrawn/never-held
/// position has no live receipt to surrender, so those attack classes are closed by
/// construction. See README "Auto red-teaming" for the full story.
///
/// # No oracle, no committee, no vote
/// The ONLY external inputs are Ethereum transactions proven by STARK-style inclusion +
/// continuity proofs against the Creditcoin attestation chain. There is no price feed at any
/// point: inception, trigger, payout.
///
/// # Self-dealing is barred at the address level
/// The borrower who caused the deficit (the `user` of `DeficitCreated`) can never name their
/// own address as either the receipt owner (`claimSurrender` check (6)) or the `payoutAddr`
/// (check (6b)) — a position whose owner or recipient IS the deficit user is skipped. The
/// residual identity-level collusion (the borrower collecting through a DIFFERENT address they
/// control) is not closable in an address-only cross-chain model and is a declared known limit
/// (see README disclosures); it is not profitable because the accomplice forfeits real capital.
contract Backstop {
    using MathLib for uint256;

    // ==================================================================== constants

    /// @notice Attestcoin / USC block-prover precompile (CC3 testnet & mainnet).
    address public constant VERIFIER_ADDRESS = 0x0000000000000000000000000000000000000FD2;
    /// @notice Event signature: `DeficitCreated(address indexed user, address indexed debtAsset, uint256 amountCreated)`.
    bytes32 public constant DEFICIT_CREATED_SIG =
        keccak256("DeficitCreated(address,address,uint256)");
    /// @notice Event signature: `PositionSurrendered(bytes32 indexed nullifier, bytes32 indexed policyId, uint64 deficitBlock, uint64 deficitTxIndex, address indexed owner, uint256 principal, uint64 eligibleBlock, address payoutAddr)`.
    bytes32 public constant POSITION_SURRENDERED_SIG =
        keccak256("PositionSurrendered(bytes32,bytes32,uint64,uint64,address,uint256,uint64,address)");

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
        address sourcePool; // emitter of DeficitCreated (the Aave pool)
        address vault; // emitter of PositionSurrendered (the InsuredVault)
        bytes32 policyId; // must equal vault.policyId()
        uint256 capacity; // total underwriter principal
        uint256 committed; // Σ coveredAmount over open (non-finalized) events
        uint256 losses; // Σ paid out to claimants (permanent)
        uint256 reserve; // Σ (coveredAmount - claimedAmount) over open events
    }

    /// @notice debtAsset => market (the market key is the insured asset).
    mapping(address => Market) public markets;

    struct SurrenderRecord {
        address payoutAddr;
        uint256 principal;
    }

    struct CoverageEvent {
        uint64 chainKey;
        uint64 height; // snapshot block: the deficit transaction's block
        uint64 txIndex; // + height → unique deficit identity
        address debtAsset;
        address deficitUser; // PRIMARY borrower (first deficit log) — informational; see isDeficitUser for the full bar set
        uint256 amountCreated; // the deficit amount reported by Aave
        uint256 coveredAmount; // what Backstop committed (capped by available coverage)
        uint256 claimedAmount; // distributed so far
        uint256 totalSurrendered; // W, frozen at finalize
        uint256 expiryBlock;
        bool finalized;
        mapping(address => bool) isDeficitUser; // ALL borrowers aggregated into this event — barred from claiming (owner + payoutAddr)
        SurrenderRecord[] surrenders; // for the finalize sweep
    }

    /// @notice Coverage events, id = index in this array.
    CoverageEvent[] public events;

    struct Underwriter {
        uint256 principal;
    }

    /// @notice underwriter => debtAsset => position.
    mapping(address => mapping(address => Underwriter)) public underwriters;

    /// @notice Replay protection for proven deficit queries — PER-ASSET key:
    ///         keccak256(abi.encode(chainKey, keccak256(encodedTransaction), debtAsset)) — intrinsic
    ///         to the (tx, asset), so distinct assets are independent and an asset skipped for lack
    ///         of coverage stays re-submittable later (two-phase aggregation sizes coverage once per
    ///         asset, so a same-asset deficit is never left partially covered by an interleaved
    ///         co-log).
    mapping(bytes32 => bool) public processedQueries;

    /// @notice Replay protection for surrendered receipts: nullifier => claimed (contract-level,
    ///         NOT per-event — a receipt is claimable exactly once, ever). The key is
    ///         keccak256(abi.encode(chainKey, nullifier)); use `isSurrenderProcessed` (the public
    ///         mapping getter exposes the raw key, not the nullifier).
    mapping(bytes32 => bool) public processedSurrenders;

    /// @notice Σ over all markets of open-event covered amounts (I5 — replaces the O(events) loop).
    uint256 public totalReserve;

    /// @notice Σ underwriter principal across all markets (I3 — sweep can never touch it).
    uint256 public totalPrincipal;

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
    event SurrenderRegistered(
        uint256 indexed eventId,
        bytes32 indexed nullifier,
        address indexed payoutAddr,
        uint256 principal
    );
    event ClaimPaid(
        uint256 indexed eventId,
        address indexed payoutAddr,
        uint256 principal,
        uint256 payoutAmount
    );
    event EventFinalized(uint256 indexed eventId, uint256 releasedAmount);
    event MarketRegistered(address indexed debtAsset, uint64 chainKey, address sourcePool, address vault, bytes32 policyId);
    event MarketDeregistered(address indexed debtAsset);
    event SourcePoolSet(uint64 indexed chainKey, address sourcePool);
    event Underwritten(address indexed underwriter, address indexed debtAsset, uint256 amount);
    event UnderwritingWithdrawn(address indexed underwriter, address indexed debtAsset, uint256 amount);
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

    /// @notice Register an insurable market keyed by its debt asset. IMMUTABLE per epoch: a
    ///         registered market cannot be re-registered while registered (deregister first).
    ///         `policyId_` must equal the InsuredVault's `policyId()`; it is computed as
    ///         keccak256(abi.encode(chainKey, sourcePool, debtAsset)) — no vault address inside,
    ///         which avoids the deploy circular dependency (the vault needs policyId at
    ///         construction). Re-registering after `deregisterMarket` with a NEW vault + NEW
    ///         policyId is the intended way to roll an epoch (old receipts fail the policyId
    ///         check and cannot claim against the new epoch). An epoch roll is ONLY safe with
    ///         the market fully settled (all events finalized and all underwriting withdrawn) —
    ///         the `deregisterMarket` guard now enforces it.
    function registerMarket(
        address debtAsset,
        uint64 chainKey,
        address sourcePool_,
        address vault_,
        bytes32 policyId_
    ) external onlyOwner {
        require(debtAsset != address(0) && sourcePool_ != address(0) && vault_ != address(0), "Backstop: zero");
        require(!markets[debtAsset].registered, "Backstop: already registered"); // immutability within an epoch
        markets[debtAsset] = Market({
            registered: true,
            chainKey: chainKey,
            sourcePool: sourcePool_,
            vault: vault_,
            policyId: policyId_,
            capacity: 0,
            committed: 0,
            losses: 0,
            reserve: 0
        });
        emit MarketRegistered(debtAsset, chainKey, sourcePool_, vault_, policyId_);
    }

    function deregisterMarket(address debtAsset) external onlyOwner {
        Market storage m = markets[debtAsset];
        require(m.registered, "Backstop: not registered");
        require(m.committed == 0 && m.reserve == 0, "Backstop: open coverage; finalize first");
        require(m.capacity == 0, "Backstop: capacity present; withdraw underwriting first");
        m.registered = false;
        emit MarketDeregistered(debtAsset);
    }

    /// @notice Rescue mis-sent tokens (owner only). The pool token itself can be swept only up to
    ///         the amount that is neither underwriter principal nor reserved for open coverage —
    ///         principal and reserve can never be drained (I3).
    function sweep(address token, address to, uint256 amount) external onlyOwner {
        require(to != address(0), "Backstop: zero to");
        if (token == poolToken) {
            uint256 obligations = totalPrincipal + totalReserve;
            uint256 bal = IERC20Minimal(poolToken).balanceOf(address(this));
            uint256 available = bal > obligations ? bal - obligations : 0;
            require(amount <= available, "Backstop: sweep would break coverage");
        }
        IERC20Minimal(token).transfer(to, amount);
        emit Swept(token, to, amount);
    }

    // ==================================================================== underwriters

    /// @notice Deposit capacity into a market. v1 has NO on-chain fee/yield model (see README
    ///         disclosures): underwriters provide capital without earning yield in v1.
    function underwrite(address debtAsset, uint256 amount) external whenNotPaused {
        require(amount > 0, "Backstop: zero amount");
        Market storage m = _requireMarket(debtAsset);
        Underwriter storage u = underwriters[msg.sender][debtAsset];
        u.principal += amount;
        totalPrincipal += amount;
        m.capacity += amount;
        require(IERC20Minimal(poolToken).transferFrom(msg.sender, address(this), amount), "Backstop: transfer failed");
        emit Underwritten(msg.sender, debtAsset, amount);
    }

    /// @notice Withdraw unexposed principal. Capacity backing open coverage (or already lost to
    ///         claims) is not withdrawable until events finalize.
    function withdrawUnderwriting(address debtAsset, uint256 amount) external whenNotPaused {
        require(amount > 0, "Backstop: zero amount");
        Market storage m = _requireMarket(debtAsset);
        Underwriter storage u = underwriters[msg.sender][debtAsset];
        uint256 free = _freePrincipal(u.principal, m);
        require(amount <= free, "Backstop: principal is exposed");
        _checkLiquidity(amount);
        u.principal -= amount;
        totalPrincipal -= amount;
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

        EvmV1Decoder.ReceiptFields memory receipt = _decodeReceipt(encodedTransaction);
        EvmV1Decoder.LogEntry[] memory logs = EvmV1Decoder.getLogsByEventSignature(receipt, DEFICIT_CREATED_SIG);
        require(logs.length > 0, "Backstop: no DeficitCreated event");

        bytes32 txHash = keccak256(encodedTransaction); // intrinsic to the tx bytes

        // Two-phase so coverage is order-independent: (1) aggregate all same-asset deficits in this
        // tx by asset (first-appearance order); (2) size each asset's coverage ONCE against the
        // availability at its turn; (3) bar every aggregated borrower. A single incremental pass
        // under-covered when an unrelated asset consumed shared liquidity between two folds of the
        // same asset. Per-asset replay key so an asset skipped for lack of coverage stays re-submittable.

        // ---- PASS 1: aggregate amounts per asset (first-appearance order) ----
        address[] memory assets = new address[](logs.length);
        uint256[] memory sums = new uint256[](logs.length);
        address[] memory firstUser = new address[](logs.length);
        uint256 nAssets = 0;
        for (uint256 i = 0; i < logs.length; i++) {
            (bool ok, address user, address asset, uint256 amount) = _parseDeficitLog(logs[i], sourcePool, chainKey);
            if (!ok) continue;
            uint256 idx = type(uint256).max;
            for (uint256 k = 0; k < nAssets; k++) {
                if (assets[k] == asset) { idx = k; break; }
            }
            if (idx == type(uint256).max) {
                assets[nAssets] = asset;
                sums[nAssets] = amount;
                firstUser[nAssets] = user;
                nAssets++;
            } else {
                sums[idx] += amount;
            }
        }

        // ---- PASS 2: one event per asset; coverage sized ONCE against current availability ----
        uint256[] memory eventIds = new uint256[](nAssets);
        bool[] memory created = new bool[](nAssets);
        bool any = false;
        for (uint256 k = 0; k < nAssets; k++) {
            Market storage m = markets[assets[k]];
            bytes32 queryKey = keccak256(abi.encode(chainKey, txHash, assets[k]));
            if (processedQueries[queryKey]) continue;      // this (tx,asset) already covered
            uint256 avail = _availableCoverage(m);
            uint256 coveredAmount = sums[k] < avail ? sums[k] : avail;
            if (coveredAmount == 0) continue;              // no coverage now → key NOT set → retryable later
            processedQueries[queryKey] = true;

            uint256 eventId = events.length;
            CoverageEvent storage ev = events.push();
            ev.chainKey = chainKey;
            ev.height = blockHeight;
            ev.txIndex = txIndex;
            ev.debtAsset = assets[k];
            ev.deficitUser = firstUser[k];                 // primary (DeficitProven + view)
            ev.isDeficitUser[firstUser[k]] = true;
            ev.amountCreated = sums[k];
            ev.coveredAmount = coveredAmount;
            ev.expiryBlock = block.number + claimWindowBlocks;

            m.committed += coveredAmount;
            m.reserve += coveredAmount;
            totalReserve += coveredAmount;

            eventIds[k] = eventId;
            created[k] = true;
            any = true;

            emit DeficitProven(eventId, chainKey, blockHeight, txIndex, assets[k], firstUser[k], sums[k], coveredAmount);
        }
        require(any, "Backstop: no processable deficit");

        // ---- PASS 3: bar EVERY aggregated borrower of each created event (self-dealing) ----
        for (uint256 i = 0; i < logs.length; i++) {
            (bool ok, address user, address asset, ) = _parseDeficitLog(logs[i], sourcePool, chainKey);
            if (!ok) continue;
            for (uint256 k = 0; k < nAssets; k++) {
                if (assets[k] == asset) {
                    if (created[k]) events[eventIds[k]].isDeficitUser[user] = true;
                    break;
                }
            }
        }
    }

    // ==================================================================== surrender claims

    /// @notice Prove — with a second inclusion proof — that a `PositionSurrendered` log was
    ///         emitted by the registered InsuredVault, tied to exactly this deficit, and
    ///         register the receipt owner's payout. Registration is only possible inside the
    ///         claim window; once it closes, `finalizeEvent` distributes every registered
    ///         surrender's share in one deterministic sweep (the denominator W is frozen).
    ///
    ///         Anti-front-run: `payoutAddr` is fixed by the receipt owner inside
    ///         `vault.surrender()` and embedded in the vault-emitted log, so ANYONE may relay
    ///         the proof — funds always go to `payoutAddr`.
    function claimSurrender(
        uint256 eventId,
        uint64 chainKey,
        uint64 blockHeight, // ⚠ the SURRENDER tx's block, NOT the deficit block
        bytes calldata encodedTransaction,
        bytes32 merkleRoot,
        ProofSibling[] calldata siblings,
        bytes32 lowerEndpointDigest,
        bytes32[] calldata continuityRoots
    ) external whenNotPaused {
        CoverageEvent storage ev = events[eventId];
        require(!ev.finalized, "Backstop: finalized");
        require(block.number <= ev.expiryBlock, "Backstop: window closed");
        require(chainKey == ev.chainKey, "Backstop: wrong chain");

        Market storage m = _requireMarket(ev.debtAsset);

        // verify the surrender tx inclusion (same precompile path as submitDeficitProof)
        _verifyTx(chainKey, blockHeight, encodedTransaction, merkleRoot, siblings, lowerEndpointDigest, continuityRoots);
        EvmV1Decoder.ReceiptFields memory receipt = _decodeReceipt(encodedTransaction); // requires receiptStatus == 1
        EvmV1Decoder.LogEntry[] memory logs = EvmV1Decoder.getLogsByEventSignature(receipt, POSITION_SURRENDERED_SIG);
        require(logs.length > 0, "Backstop: no PositionSurrendered");

        bool matched;
        for (uint256 i = 0; i < logs.length; i++) {
            EvmV1Decoder.LogEntry memory log = logs[i];
            if (log.address_ != m.vault) continue;            // (1) emisor = vault registrado
            if (log.topics.length < 4) continue;              // nullifier, policyId, owner
            bytes32 nullifier = log.topics[1];
            bytes32 pid = log.topics[2];
            address sOwner = address(uint160(uint256(log.topics[3])));
            (uint64 deficitBlock, uint64 deficitTxIndex, uint256 principal, uint64 eligibleBlock, address payoutAddr)
                = abi.decode(log.data, (uint64, uint64, uint256, uint64, address));

            if (pid != m.policyId) continue;                  // (2) policy/epoch
            if (deficitBlock != ev.height) continue;          // (3) block del déficit
            if (deficitTxIndex != ev.txIndex) continue;       // (4) + posición en el bloque
            if (eligibleBlock >= ev.height) continue;         // (5) snapshot: posición ANTES del déficit
            if (ev.isDeficitUser[sOwner]) continue;           // (6) self-dealing (owner) — ANY aggregated borrower
            if (ev.isDeficitUser[payoutAddr]) continue;       // (6b/#1) self-dealing (recipient) — ANY aggregated borrower
            if (payoutAddr == address(0) || principal == 0) continue; // bien formado
            bytes32 sKey = keccak256(abi.encode(chainKey, nullifier)); // (7) replay, domain-separated por chain (#7)
            if (processedSurrenders[sKey]) continue;
            processedSurrenders[sKey] = true;

            ev.surrenders.push(SurrenderRecord(payoutAddr, principal));
            ev.totalSurrendered += principal;
            matched = true;
            emit SurrenderRegistered(eventId, nullifier, payoutAddr, principal);
        }
        require(matched, "Backstop: no matching surrender");
    }

    /// @notice After the claim window, distribute every registered surrender's share and release
    ///         any remainder back to the pool. Anyone can call — payouts are deterministic
    ///         (frozen W) and the release only reduces the reserve.
    ///         Math guarantees: if W <= C, Σ payout = W ≤ C; if W > C, Σ mulDiv(C, p_i, W) ≤ C
    ///         (round-down). Never pays more than C. `finalized` is set BEFORE any transfer, so
    ///         re-entrant finalize reverts (I4).
    function finalizeEvent(uint256 eventId) external {
        CoverageEvent storage ev = events[eventId];
        require(!ev.finalized, "Backstop: already finalized");
        require(block.number > ev.expiryBlock, "Backstop: window still open");
        Market storage m = _requireMarket(ev.debtAsset);

        uint256 C = ev.coveredAmount;
        uint256 W = ev.totalSurrendered;

        // ---- EFFECTS FIRST (before any transfer) ----
        ev.finalized = true;
        m.committed -= C;
        m.reserve -= C;
        totalReserve -= C;

        uint256 distributed;
        uint256 n = ev.surrenders.length;
        // ev.finalized is already true, so a re-entrant finalize reverts; per-item transfer after
        // that item's accounting is therefore safe.
        for (uint256 i = 0; i < n; i++) {
            uint256 p = ev.surrenders[i].principal;
            uint256 payout = W <= C ? p : MathLib.mulDiv(C, p, W); // cap to principal when coverage suffices
            if (payout == 0) continue;
            distributed += payout;
            m.losses += payout;
            ev.claimedAmount += payout;
            require(IERC20Minimal(poolToken).transfer(ev.surrenders[i].payoutAddr, payout), "Backstop: transfer");
            emit ClaimPaid(eventId, ev.surrenders[i].payoutAddr, p, payout);
        }
        emit EventFinalized(eventId, C - distributed); // remainder released back to the pool
    }

    // ==================================================================== views

    function eventCount() external view returns (uint256) {
        return events.length;
    }

    /// @notice True if a surrender (by its raw nullifier on `chainKey`) was already claimed.
    function isSurrenderProcessed(uint64 chainKey, bytes32 nullifier) external view returns (bool) {
        return processedSurrenders[keccak256(abi.encode(chainKey, nullifier))];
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
            totalSurrendered: ev.totalSurrendered,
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
            vault: m.vault,
            policyId: m.policyId,
            capacity: m.capacity,
            committed: m.committed,
            losses: m.losses,
            reserve: m.reserve
        });
    }

    function getUnderwriter(address who, address debtAsset) external view returns (UnderwriterView memory) {
        Underwriter storage u = underwriters[who][debtAsset];
        return UnderwriterView({principal: u.principal});
    }

    function availableCoverage(address debtAsset) external view returns (uint256) {
        return _availableCoverage(markets[debtAsset]);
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
        uint256 totalSurrendered;
        uint256 expiryBlock;
        bool finalized;
    }

    struct MarketView {
        bool registered;
        uint64 chainKey;
        address sourcePool;
        address vault;
        bytes32 policyId;
        uint256 capacity;
        uint256 committed;
        uint256 losses;
        uint256 reserve;
    }

    struct UnderwriterView {
        uint256 principal;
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

    function _requireMarket(address debtAsset) internal view returns (Market storage) {
        Market storage m = markets[debtAsset];
        require(m.registered, "Backstop: market not registered");
        return m;
    }

    /// @notice Parse + validate ONE DeficitCreated log against the source pool and market registry.
    ///         ok=false for foreign emitters, malformed logs, zero amount, or unregistered /
    ///         wrong-chain / wrong-pool markets. Used by submitDeficitProof's aggregation passes.
    function _parseDeficitLog(EvmV1Decoder.LogEntry memory log, address sourcePool, uint64 chainKey)
        internal
        view
        returns (bool ok, address deficitUser, address debtAsset, uint256 amountCreated)
    {
        if (log.address_ != sourcePool) return (false, address(0), address(0), 0);
        if (log.topics.length < 3) return (false, address(0), address(0), 0);
        deficitUser = address(uint160(uint256(log.topics[1])));
        debtAsset = address(uint160(uint256(log.topics[2])));
        amountCreated = abi.decode(log.data, (uint256));
        if (amountCreated == 0) return (false, address(0), address(0), 0);
        Market storage m = markets[debtAsset];
        if (!m.registered || m.chainKey != chainKey || m.sourcePool != sourcePool)
            return (false, address(0), address(0), 0);
        return (true, deficitUser, debtAsset, amountCreated);
    }

    /// @notice Coverage the pool can still commit to: capacity minus open commitments, bounded by
    ///         the liquidity actually in the pool (claims must always be payable). Uses the
    ///         `totalReserve` counter (I5 — no O(events) loop).
    function _availableCoverage(Market storage m) internal view returns (uint256) {
        uint256 byCapacity = m.capacity - m.committed;
        uint256 byLiquidity = _freeLiquidity();
        return byCapacity < byLiquidity ? byCapacity : byLiquidity;
    }

    /// @notice Pool balance not reserved for open coverage events (I5 counter).
    function _freeLiquidity() internal view returns (uint256) {
        uint256 bal = IERC20Minimal(poolToken).balanceOf(address(this));
        return bal > totalReserve ? bal - totalReserve : 0;
    }

    function _checkLiquidity(uint256 amount) internal view {
        require(_freeLiquidity() >= amount, "Backstop: pool illiquid");
    }

    /// @notice Principal not backing open coverage or already-lost claims.
    function _freePrincipal(uint256 principal, Market storage m) internal view returns (uint256) {
        uint256 exposure = m.losses + m.reserve;
        if (exposure == 0) return principal;
        uint256 share = principal.mulDiv(exposure, m.capacity);
        return share >= principal ? 0 : principal - share;
    }
}

/// @title IERC20Minimal
/// @notice The small ERC20 surface Backstop needs (pool token + rescue sweeps).
interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}
