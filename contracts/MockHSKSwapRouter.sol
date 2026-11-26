// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MeridianTradingVault.sol";

contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory _name, string memory _symbol, uint8 _decimals) {
        name = _name;
        symbol = _symbol;
        decimals = _decimals;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        require(balanceOf[msg.sender] >= value, "ERC20: insufficient");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        require(balanceOf[from] >= value, "ERC20: insufficient");
        require(allowance[from][msg.sender] >= value, "ERC20: allowance");
        allowance[from][msg.sender] -= value;
        balanceOf[from] -= value;
        balanceOf[to] += value;
        return true;
    }
}

/**
 * @title MockHSKSwapRouter
 * @notice Simulates HSKSwap V3 SwapRouter02 exactInputSingle with configurable exchange rate & adverse slippage
 *         so local EVM tests can verify normal fills, sandwich slippage reverts, and stop-loss exits.
 */
contract MockHSKSwapRouter is IHSKSwapRouter02 {
    // Rate scaled by 1e18: amountOut = (amountIn * rateE18) / 1e18
    uint256 public rateE18 = 1e18;
    uint256 public simulatedSlippageBps = 0;

    function setRate(uint256 _rateE18, uint256 _slippageBps) external {
        rateE18 = _rateE18;
        simulatedSlippageBps = _slippageBps;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        override
        returns (uint256 amountOut)
    {
        require(IERC20(params.tokenIn).transferFrom(msg.sender, address(this), params.amountIn), "router: pull failed");
        uint256 grossOut = (params.amountIn * rateE18) / 1e18;
        amountOut = (grossOut * (10_000 - simulatedSlippageBps)) / 10_000;
        require(IERC20(params.tokenOut).transfer(params.recipient, amountOut), "router: push failed");
    }
}
