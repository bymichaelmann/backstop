/**
 * Minimal ABI fragments for driving the demo Aave v3 market on Sepolia.
 *
 * Signatures are copied verbatim from aave-dao/aave-v3-origin (submodule, tag v3.3.0):
 *   src/contracts/interfaces/IPool.sol, IPoolConfigurator.sol, IPriceOracleGetter.sol
 * plus a mock price-source (setAssetPrice) and ERC20.
 */

export const POOL_ABI = [
  "function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external",
  "function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external",
  "function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken) external",
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "function getReserveData(address asset) view returns (tuple(uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury) data)",
] as const;

export const POOL_CONFIGURATOR_ABI = [
  "function setReserveBorrowing(address asset, bool enabled) external",
  "function configureReserveAsCollateral(address asset, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus) external",
  "function setReserveFactor(address asset, uint256 newReserveFactor) external",
  "function setBorrowCap(address asset, uint256 newBorrowCap) external",
  "function setSupplyCap(address asset, uint256 newSupplyCap) external",
  "function setBorrowableInIsolation(address asset, bool borrowable) external",
  "function setLiquidationProtocolFee(address asset, uint256 newFee) external",
  "function setDebtCeiling(address asset, uint256 newDebtCeiling) external",
  "function setSiloedBorrowing(address asset, bool siloed) external",
] as const;

export const ACL_MANAGER_ABI = [
  "function addPoolAdmin(address admin) external",
  "function isPoolAdmin(address admin) view returns (bool)",
  "function addRiskAdmin(address admin) external",
] as const;

export const AAVE_ORACLE_ABI = [
  "function getAssetPrice(address asset) view returns (uint256)",
  "function setAssetSources(address[] assets, address[] sources) external",
] as const;

/** Simple mock price source: returns whatever price was set last. */
export const MOCK_PRICE_SOURCE_ABI = [
  "function setPrice(uint256 price) external",
  "function latestAnswer() view returns (int256)",
] as const;

export const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount) external",
] as const;
