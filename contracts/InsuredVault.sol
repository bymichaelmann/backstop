// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title IAavePool
/// @notice The minimal Aave v3 Pool surface the vault needs. Deliberately NOT the full Aave
///         interface — the vault must never drag in the Aave codebase (see README anti-choke
///         note): only `supply` and `withdraw` are used.
interface IAavePool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
}

/// @title IERC20
/// @notice The small ERC20 surface the vault needs for the insured asset and the aToken
///         (custody bookkeeping only).
interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title InsuredVault
/// @notice Immutable, one-instance-per-policy custody contract on the SOURCE chain (Ethereum
///         Sepolia in the demo). Depositors deposit the insured asset through the vault; the
///         vault supplies it to Aave (custodying the aTokens) and mints a NON-TRANSFERABLE
///         receipt. To claim Backstop coverage the depositor *surrenders* the receipt — the
///         vault burns it irreversibly and emits `PositionSurrendered`. Backstop pays only
///         against an Attestcoin proof of that surrender (see contracts/Backstop.sol
///         `claimSurrender`).
///
/// # Why this closes the claim-by-Supply bug (C1)
/// The Attestcoin precompile proves transaction inclusion, not account state, so a past
/// `Supply` event could not prove a *balance at the deficit block* (exited depositors,
/// flash-supplies, recycled loops). Here eligibility is a one-time consumable capability:
/// a burned/withdrawn/never-held position has no live receipt to surrender, so all three
/// attack classes are closed by construction.
///
/// # Trust model
/// The vault is deliberately dumb: it never checks anything about the deficit. It only knows
/// its own `block.number` (trustworthy) and its own receipts. Backstop does all deficit
/// matching. The only field the vault stamps that Backstop trusts for snapshot soundness —
/// `eligibleBlock` — is derived from the vault's own `block.number` at deposit, which cannot
/// be forged.
///
/// # Known v1 limitations (see README "Disclosures")
/// - Surrendered aTokens stay locked in the vault forever in v1 (disposition/subrogation out
///   of scope).
/// - Interest accrued on aTokens beyond `principal` stays in the vault as surplus (out of
///   scope); withdrawing `principal` is always covered because the vault's aToken balance only
///   grows with interest and surrendered positions are never withdrawn.
contract InsuredVault {
    // ==================================================================== immutable config

    /// @notice Aave v3 Pool on the source chain.
    address public immutable pool;
    /// @notice Insured debt asset (the asset supplied to Aave).
    address public immutable asset;
    /// @notice aToken for `asset` (custody bookkeeping only).
    address public immutable aToken;
    /// @notice MUST equal the Backstop market's policyId (see Backstop.sol registerMarket and
    ///         the deploy-ordering note there). Computed as keccak256(abi.encode(chainKey,
    ///         sourcePool, debtAsset)) — no vault address inside, so the vault and the market
    ///         can agree without a circular dependency.
    bytes32 public immutable policyId;
    /// @notice Blocks added to the deposit block to form `eligibleBlock`. Demo value 0;
    ///         production recommendation is >= a few minutes of blocks to defeat mempool
    ///         front-running of a visible deficit.
    uint64 public immutable eligibilityDelayBlocks;

    // ==================================================================== receipt model

    enum ReceiptState { NONE, ALIVE, WITHDRAWN, SURRENDERED }

    struct Receipt {
        address owner; // fixed at mint; receipts are NON-TRANSFERABLE (no transfer fn exists)
        uint256 principal; // asset amount supplied = the insured amount
        uint256 aTokenAmount; // aTokens minted at deposit (custody bookkeeping)
        uint64 depositBlock; // vault's own block.number at deposit
        ReceiptState state;
    }

    mapping(uint256 => Receipt) public receipts;
    /// @notice Starts at 0; the first receipt id is 0.
    uint256 public nextReceiptId;
    /// @notice Non-withdrawable bucket (accounting only) — surrendered aTokens are locked.
    uint256 public surrenderedAToken;

    // ==================================================================== events

    event PositionOpened(
        uint256 indexed receiptId,
        address indexed owner,
        uint256 principal,
        uint256 aTokenAmount,
        uint64 depositBlock
    );
    event PositionWithdrawn(uint256 indexed receiptId, address indexed owner, uint256 principal);

    // EXACT signature — Backstop and the client decode this. Do not reorder.
    // indexed: nullifier, policyId, owner (topics[1..3]); everything else in data.
    event PositionSurrendered(
        bytes32 indexed nullifier,
        bytes32 indexed policyId,
        uint64 deficitBlock, // data[0]
        uint64 deficitTxIndex, // data[1]
        address indexed owner,
        uint256 principal, // data[2]
        uint64 eligibleBlock, // data[3]
        address payoutAddr // data[4] — CC3 address that receives the payout
    );

    // ==================================================================== constructor

    constructor(
        address pool_,
        address asset_,
        address aToken_,
        bytes32 policyId_,
        uint64 eligibilityDelayBlocks_
    ) {
        require(pool_ != address(0) && asset_ != address(0) && aToken_ != address(0), "Vault: zero address");
        pool = pool_;
        asset = asset_;
        aToken = aToken_;
        policyId = policyId_;
        eligibilityDelayBlocks = eligibilityDelayBlocks_;
    }

    // ==================================================================== functions

    /// @notice Deposit `amount` of the insured asset: pull it, supply it to Aave on behalf of
    ///         the vault, and mint a non-transferable receipt. The vault custodies the aTokens.
    function deposit(uint256 amount) external returns (uint256 receiptId) {
        require(amount > 0, "Vault: zero");
        require(IERC20(asset).transferFrom(msg.sender, address(this), amount), "Vault: transferFrom");
        IERC20(asset).approve(pool, amount);
        uint256 aBefore = IERC20(aToken).balanceOf(address(this));
        IAavePool(pool).supply(asset, amount, address(this), 0); // vault custodies the aTokens
        uint256 aMinted = IERC20(aToken).balanceOf(address(this)) - aBefore;
        receiptId = nextReceiptId++;
        receipts[receiptId] = Receipt(msg.sender, amount, aMinted, uint64(block.number), ReceiptState.ALIVE);
        emit PositionOpened(receiptId, msg.sender, amount, aMinted, uint64(block.number));
    }

    /// @notice Withdraw the principal of a live receipt directly to the owner. Consumes the
    ///         receipt (CEI: state before external call); interest stays in the vault as surplus.
    function withdraw(uint256 receiptId) external {
        Receipt storage r = receipts[receiptId];
        require(r.owner == msg.sender, "Vault: not owner");
        require(r.state == ReceiptState.ALIVE, "Vault: not alive");
        r.state = ReceiptState.WITHDRAWN; // consume receipt (CEI: state before external call)
        uint256 got = IAavePool(pool).withdraw(asset, r.principal, msg.sender); // principal only
        emit PositionWithdrawn(receiptId, msg.sender, got);
    }

    /// @notice BURN a live receipt irreversibly and emit `PositionSurrendered` — the claim
    ///         capability that Backstop pays against. The vault does NOT verify
    ///         `deficitBlock`/`deficitTxIndex`: a surrenderer who names the wrong deficit only
    ///         burns their own receipt for nothing (self-harm, not an exploit). The client must
    ///         fill these correctly from the verified deficit event.
    function surrender(
        uint256 receiptId,
        uint64 deficitBlock,
        uint64 deficitTxIndex,
        address payoutAddr
    ) external {
        Receipt storage r = receipts[receiptId];
        require(r.owner == msg.sender, "Vault: not owner");
        require(r.state == ReceiptState.ALIVE, "Vault: not alive");
        require(payoutAddr != address(0), "Vault: zero payout");
        r.state = ReceiptState.SURRENDERED; // BURN — irreversible; aTokens stay locked forever
        surrenderedAToken += r.aTokenAmount; // move to non-withdrawable bucket
        bytes32 nullifier = keccak256(abi.encode(address(this), receiptId));
        uint64 eligibleBlock = r.depositBlock + eligibilityDelayBlocks;
        emit PositionSurrendered(nullifier, policyId, deficitBlock, deficitTxIndex, msg.sender, r.principal, eligibleBlock, payoutAddr);
    }
}
