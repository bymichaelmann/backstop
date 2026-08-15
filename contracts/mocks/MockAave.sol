// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title MockAToken
/// @notice Minimal aToken double for deterministic tests: minted to the vault on `supply`,
///         burned on `withdraw`. Only the surface `InsuredVault` touches (balanceOf) plus the
///         two administrative functions MockAavePool calls.
interface IMinimalERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

contract MockAToken {
    string public constant name = "Mock aUSDC";
    string public constant symbol = "aUSDC";
    uint8 public constant decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    address public immutable pool;

    constructor(address pool_) {
        pool = pool_;
    }

    modifier onlyPool() {
        require(msg.sender == pool, "MockAToken: only pool");
        _;
    }

    function mint(address to, uint256 amount) external onlyPool {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function burn(address from, uint256 amount) external onlyPool {
        require(balanceOf[from] >= amount, "MockAToken: insufficient");
        balanceOf[from] -= amount;
        totalSupply -= amount;
    }
}

/// @title MockAavePool
/// @notice Test double for the Aave v3 Pool's `supply`/`withdraw` surface that InsuredVault
///         uses. `supply` pulls the asset from the vault and mints aTokens 1:1; `withdraw`
///         burns aTokens and sends the asset to the recipient. Deterministic, no RPC.
contract MockAavePool {
    address public immutable asset;
    MockAToken public immutable aToken;

    /// @notice The one permitted supplier/withdrawer is the vault (the tests scope this mock to
    ///         the vault, mirroring that only the vault moves the insured positions).
    address public vault;

    constructor(address asset_) {
        asset = asset_;
        aToken = new MockAToken(address(this));
    }

    function setVault(address vault_) external {
        vault = vault_;
    }

    function supply(address asset_, uint256 amount, address onBehalfOf, uint16) external {
        require(msg.sender == vault, "MockAavePool: only vault");
        require(asset_ == asset, "MockAavePool: wrong asset");
        require(IMinimalERC20(asset).transferFrom(msg.sender, address(this), amount), "MockAavePool: pull failed");
        aToken.mint(onBehalfOf, amount);
    }

    function withdraw(address asset_, uint256 amount, address to) external returns (uint256) {
        require(msg.sender == vault, "MockAavePool: only vault");
        require(asset_ == asset, "MockAavePool: wrong asset");
        aToken.burn(msg.sender, amount);
        require(IMinimalERC20(asset).transfer(to, amount), "MockAavePool: push failed");
        return amount;
    }
}
