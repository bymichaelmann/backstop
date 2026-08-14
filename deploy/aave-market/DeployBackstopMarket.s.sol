// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import {Script} from 'forge-std/Script.sol';
import {console} from 'forge-std/console.sol';

import {DefaultMarketInput} from '../src/deployments/inputs/DefaultMarketInput.sol';
import {AaveV3BatchOrchestration} from '../src/deployments/projects/aave-v3-batched/AaveV3BatchOrchestration.sol';
import '../src/deployments/interfaces/IMarketReportTypes.sol';
import {TestnetERC20} from '../src/contracts/mocks/testnet-helpers/TestnetERC20.sol';
import {ConfiguratorInputTypes} from '../src/contracts/protocol/libraries/types/ConfiguratorInputTypes.sol';
import {IDefaultInterestRateStrategyV2} from '../src/contracts/interfaces/IDefaultInterestRateStrategyV2.sol';
import {IPoolConfigurator} from '../src/contracts/interfaces/IPoolConfigurator.sol';
import {IAaveOracle} from '../src/contracts/interfaces/IAaveOracle.sol';

// Settable Chainlink-style aggregator. AaveOracle only reads latestAnswer().
contract SettableAggregator {
  int256 public answer;
  uint8 public constant decimals = 8;

  constructor(int256 a) {
    answer = a;
  }

  function setAnswer(int256 a) external {
    answer = a;
  }

  function latestAnswer() external view returns (int256) {
    return answer;
  }
}

contract DeployBackstopMarket is Script, DefaultMarketInput {
  function run() external {
    address deployer = msg.sender;

    (
      Roles memory roles,
      MarketConfig memory config,
      DeployFlags memory flags,
      MarketReport memory report
    ) = _getMarketInput(deployer);

    vm.startBroadcast();

    // 1. Deploy the core Aave v3.3 market (batched orchestration).
    report = AaveV3BatchOrchestration.deployAaveV3(deployer, roles, config, flags, report);

    // 2. Mock tokens: USDC (6dec, borrowable/debt asset) and MCOL (18dec, collateral).
    TestnetERC20 usdc = new TestnetERC20('USD Coin', 'USDC', 6, deployer);
    TestnetERC20 coll = new TestnetERC20('Mock Collateral', 'MCOL', 18, deployer);

    // 3. Settable price sources (8 decimals to match oracleDecimals).
    SettableAggregator usdcSource = new SettableAggregator(1e8); // $1
    SettableAggregator collSource = new SettableAggregator(2000e8); // $2000

    // 4. Wire oracle sources (deployer is poolAdmin).
    address[] memory assets = new address[](2);
    address[] memory sources = new address[](2);
    assets[0] = address(usdc);
    sources[0] = address(usdcSource);
    assets[1] = address(coll);
    sources[1] = address(collSource);
    IAaveOracle(report.aaveOracle).setAssetSources(assets, sources);

    // 5. List the 2 reserves.
    ConfiguratorInputTypes.InitReserveInput[]
      memory inputs = new ConfiguratorInputTypes.InitReserveInput[](2);
    inputs[0] = _initInput(report, address(usdc), 'Aave USDC', 'aUSDC', 'Aave USDC VDebt', 'vdUSDC');
    inputs[1] = _initInput(report, address(coll), 'Aave MCOL', 'aMCOL', 'Aave MCOL VDebt', 'vdMCOL');
    IPoolConfigurator(report.poolConfiguratorProxy).initReserves(inputs);

    // 6. Configure reserves.
    //    USDC: borrowable, but NOT collateral (leave LTV 0).
    IPoolConfigurator(report.poolConfiguratorProxy).setReserveBorrowing(address(usdc), true);
    //    MCOL: collateral, 75% LTV / 80% LT / 5% bonus.
    IPoolConfigurator(report.poolConfiguratorProxy).configureReserveAsCollateral(
      address(coll),
      7500,
      8000,
      10500
    );

    vm.stopBroadcast();

    console.log('POOL', report.poolProxy);
    console.log('POOLCONFIGURATOR', report.poolConfiguratorProxy);
    console.log('ACLMANAGER', report.aclManager);
    console.log('AAVEORACLE', report.aaveOracle);
    console.log('DATAPROVIDER', report.protocolDataProvider);
    console.log('ATOKENIMPL', report.aToken);
    console.log('VDEBTIMPL', report.variableDebtToken);
    console.log('TREASURY', report.treasury);
    console.log('IRSTRATEGY', report.defaultInterestRateStrategy);
    console.log('USDC', address(usdc));
    console.log('COLL', address(coll));
    console.log('USDCSOURCE', address(usdcSource));
    console.log('COLLSOURCE', address(collSource));
  }

  function _initInput(
    MarketReport memory report,
    address asset,
    string memory aName,
    string memory aSym,
    string memory vName,
    string memory vSym
  ) internal pure returns (ConfiguratorInputTypes.InitReserveInput memory input) {
    input.aTokenImpl = report.aToken;
    input.variableDebtTokenImpl = report.variableDebtToken;
    input.useVirtualBalance = true;
    input.interestRateStrategyAddress = report.defaultInterestRateStrategy;
    input.underlyingAsset = asset;
    input.treasury = report.treasury;
    input.incentivesController = report.rewardsControllerProxy;
    input.aTokenName = aName;
    input.aTokenSymbol = aSym;
    input.variableDebtTokenName = vName;
    input.variableDebtTokenSymbol = vSym;
    input.params = bytes('');
    input.interestRateData = abi.encode(
      IDefaultInterestRateStrategyV2.InterestRateData({
        optimalUsageRatio: 80_00,
        baseVariableBorrowRate: 1_00,
        variableRateSlope1: 4_00,
        variableRateSlope2: 60_00
      })
    );
  }
}
