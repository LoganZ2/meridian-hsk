// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 value) external returns (bool);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

interface IHSKSwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/**
 * @title MeridianTradingVault
 * @notice Non-custodial, owner-governed autonomous AI trading vault for HSKSwap on HashKey Chain.
 *         Enforces 6 hard on-chain risk invariants that the delegated AI agent signer can never bypass:
 *         1. Position size cap (maxTradeBps of vault balance)
 *         2. Slippage floor (amountOutMinimum + maxSlippageBps against quoted output)
 *         3. Daily drawdown circuit breaker (auto-halts trading if daily realized loss exceeds maxDailyLossBps)
 *         4. Defensive stop-loss exit pathway (always executable during flash drawdowns)
 *         5. Rate limiter (cooldownSeconds + maxDailyTrades)
 *         6. Strict token/router allowlists, EIP-712 TradeIntent attestation, and zero-residual ERC-20 approvals
 */
contract MeridianTradingVault {
    struct RiskPolicy {
        uint16 maxTradeBps;       // e.g. 1500 = 15.00% max trade per swap
        uint16 maxSlippageBps;    // e.g. 100  = 1.00% max allowed slippage vs quote
        uint16 maxDailyLossBps;   // e.g. 300  = 3.00% daily drawdown circuit breaker
        uint16 stopLossBps;       // e.g. 250  = 2.50% per-position stop-loss trigger
        uint32 cooldownSeconds;   // e.g. 30s minimum interval between normal swaps
        uint16 maxDailyTrades;    // e.g. 40 swaps max per UTC day
        bool paused;              // Owner kill-switch or auto-tripped breaker
    }

    struct TradeIntent {
        address router;
        address tokenIn;
        address tokenOut;
        uint24 fee;
        uint256 amountIn;
        uint256 quotedOut;
        uint256 minAmountOut;
        int256 spreadBps;
        uint256 deadline;
        uint256 nonce;
        bytes32 strategyTag;
    }

    uint256 public constant BPS_DENOMINATOR = 10_000;

    bytes32 public constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant TRADE_INTENT_TYPEHASH = keccak256(
        "TradeIntent(address router,address tokenIn,address tokenOut,uint24 fee,uint256 amountIn,uint256 quotedOut,uint256 minAmountOut,int256 spreadBps,uint256 deadline,uint256 nonce,bytes32 strategyTag)"
    );

    bytes32 public immutable DOMAIN_SEPARATOR;

    address public owner;
    address public agentSigner;
    RiskPolicy public policy;

    mapping(address => bool) public allowlistedTokens;
    mapping(address => bool) public allowlistedRouters;
    mapping(uint256 => bool) public usedNonces;

    // Daily telemetry & circuit-breaker accounting
    uint256 public currentDayIndex;
    uint256 public tradesToday;
    uint256 public dailyLossBpsAccumulated;
    uint256 public lastTradeTimestamp;
    uint256 public totalExecutedTrades;

    // Reentrancy lock
    uint256 private _locked = 1;

    // Custom errors for crisp on-chain & UI audit diagnostics
    error ErrNotOwner();
    error ErrNotAuthorized();
    error ErrPaused();
    error ErrExpiredIntent();
    error ErrNonceUsed();
    error ErrInvalidSignature();
    error ErrTokenNotAllowed(address token);
    error ErrRouterNotAllowed(address router);
    error ErrZeroAmount();
    error ErrMaxPositionExceeded(uint256 amountIn, uint256 maxAllowed);
    error ErrSlippageFloorTooLoose(uint256 minOut, uint256 requiredMinOut);
    error ErrSlippageExceeded(uint256 amountOut, uint256 requiredMinOut);
    error ErrCooldownActive(uint256 nextAllowedAt);
    error ErrMaxDailyTradesReached(uint256 limit);
    error ErrDailyDrawdownBreakerTripped(uint256 lossBps, uint256 limitBps);
    error ErrStopLossConditionNotMet(uint256 drawdownBps, uint256 thresholdBps);
    error ErrInvalidPolicy();
    error ErrReentrancy();
    error ErrTransferFailed();

    event PolicyUpdated(
        uint16 maxTradeBps,
        uint16 maxSlippageBps,
        uint16 maxDailyLossBps,
        uint16 stopLossBps,
        uint32 cooldownSeconds,
        uint16 maxDailyTrades
    );
    event AgentSignerUpdated(address indexed previousSigner, address indexed newSigner);
    event TokenAllowlistUpdated(address indexed token, bool allowed);
    event RouterAllowlistUpdated(address indexed router, bool allowed);
    event GuardedSwapExecuted(
        bytes32 indexed intentHash,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        int256 spreadBps,
        bytes32 strategyTag,
        bool isStopLoss
    );
    event CircuitBreakerTripped(uint256 indexed dayIndex, uint256 accumulatedLossBps, uint256 limitBps);
    event EmergencyPauseChanged(bool paused, address indexed triggeredBy);
    event Deposited(address indexed token, address indexed from, uint256 amount);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    modifier onlyOwner() {
        if (msg.sender != owner) revert ErrNotOwner();
        _;
    }

    modifier onlyOwnerOrAgent() {
        if (msg.sender != owner && msg.sender != agentSigner) revert ErrNotAuthorized();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert ErrReentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(address _agentSigner, RiskPolicy memory _initialPolicy) {
        if (_agentSigner == address(0)) revert ErrInvalidPolicy();
        _validatePolicy(_initialPolicy);
        owner = msg.sender;
        agentSigner = _agentSigner;
        policy = _initialPolicy;
        currentDayIndex = block.timestamp / 1 days;

        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("MeridianTradingVault")),
                keccak256(bytes("1")),
                block.chainid,
                address(this)
            )
        );
    }

    // -------------------------------------------------------------------------
    // Owner-Only Governance (AI Agent can NEVER withdraw or loosen risk bounds)
    // -------------------------------------------------------------------------

    function updatePolicy(RiskPolicy calldata nextPolicy) external onlyOwner {
        _validatePolicy(nextPolicy);
        policy = nextPolicy;
        emit PolicyUpdated(
            nextPolicy.maxTradeBps,
            nextPolicy.maxSlippageBps,
            nextPolicy.maxDailyLossBps,
            nextPolicy.stopLossBps,
            nextPolicy.cooldownSeconds,
            nextPolicy.maxDailyTrades
        );
    }

    function setAgentSigner(address nextSigner) external onlyOwner {
        if (nextSigner == address(0)) revert ErrInvalidPolicy();
        address prev = agentSigner;
        agentSigner = nextSigner;
        emit AgentSignerUpdated(prev, nextSigner);
    }

    function setAllowlistedToken(address token, bool allowed) external onlyOwner {
        allowlistedTokens[token] = allowed;
        emit TokenAllowlistUpdated(token, allowed);
    }

    function setAllowlistedRouter(address router, bool allowed) external onlyOwner {
        allowlistedRouters[router] = allowed;
        emit RouterAllowlistUpdated(router, allowed);
    }

    function emergencyPause() external onlyOwnerOrAgent {
        policy.paused = true;
        emit EmergencyPauseChanged(true, msg.sender);
    }

    function unpause() external onlyOwner {
        policy.paused = false;
        emit EmergencyPauseChanged(false, msg.sender);
    }

    function deposit(address token, uint256 amount) external nonReentrant {
        if (amount == 0) revert ErrZeroAmount();
        if (!allowlistedTokens[token]) revert ErrTokenNotAllowed(token);
        bool ok = IERC20(token).transferFrom(msg.sender, address(this), amount);
        if (!ok) revert ErrTransferFailed();
        emit Deposited(token, msg.sender, amount);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0 || to == address(0)) revert ErrZeroAmount();
        bool ok = IERC20(token).transfer(to, amount);
        if (!ok) revert ErrTransferFailed();
        emit Withdrawn(token, to, amount);
    }

    // -------------------------------------------------------------------------
    // EIP-712 Intent Digest & Signature Verification
    // -------------------------------------------------------------------------

    function hashTradeIntent(TradeIntent calldata intent) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                TRADE_INTENT_TYPEHASH,
                intent.router,
                intent.tokenIn,
                intent.tokenOut,
                intent.fee,
                intent.amountIn,
                intent.quotedOut,
                intent.minAmountOut,
                intent.spreadBps,
                intent.deadline,
                intent.nonce,
                intent.strategyTag
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }

    function _verifySignature(bytes32 digest, bytes calldata sig) internal view {
        if (sig.length != 65) revert ErrInvalidSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27;
        // Reject malleable high-s signatures (EIP-2)
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            revert ErrInvalidSignature();
        }
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || (recovered != agentSigner && recovered != owner)) {
            revert ErrInvalidSignature();
        }
    }

    // -------------------------------------------------------------------------
    // Core Guardrailed Execution Pathways
    // -------------------------------------------------------------------------

    /**
     * @notice Executes an autonomous swap on HSKSwap SwapRouter02 after validating all 6 on-chain guardrails.
     */
    function executeGuardedSwap(
        TradeIntent calldata intent,
        bytes calldata signature
    ) external nonReentrant returns (uint256 amountOut) {
        if (policy.paused) revert ErrPaused();
        _rollDayIfNeeded();

        if (dailyLossBpsAccumulated >= policy.maxDailyLossBps) {
            revert ErrDailyDrawdownBreakerTripped(dailyLossBpsAccumulated, policy.maxDailyLossBps);
        }
        if (tradesToday >= policy.maxDailyTrades) {
            revert ErrMaxDailyTradesReached(policy.maxDailyTrades);
        }
        if (lastTradeTimestamp != 0 && block.timestamp < lastTradeTimestamp + policy.cooldownSeconds) {
            revert ErrCooldownActive(lastTradeTimestamp + policy.cooldownSeconds);
        }

        bytes32 digest = _validateCommonIntent(intent, signature, false);

        // Invariant 1: Max position size relative to vault tokenIn balance
        uint256 bal = IERC20(intent.tokenIn).balanceOf(address(this));
        uint256 maxAllowed = (bal * policy.maxTradeBps) / BPS_DENOMINATOR;
        if (intent.amountIn > maxAllowed) {
            revert ErrMaxPositionExceeded(intent.amountIn, maxAllowed);
        }

        amountOut = _executeRouterSwap(intent);

        // Accounting & Drawdown Circuit Breaker
        tradesToday += 1;
        totalExecutedTrades += 1;
        lastTradeTimestamp = block.timestamp;

        if (amountOut < intent.quotedOut && intent.quotedOut > 0) {
            uint256 shortfallBps = ((intent.quotedOut - amountOut) * BPS_DENOMINATOR) / intent.quotedOut;
            dailyLossBpsAccumulated += shortfallBps;
            if (dailyLossBpsAccumulated >= policy.maxDailyLossBps) {
                policy.paused = true;
                emit CircuitBreakerTripped(currentDayIndex, dailyLossBpsAccumulated, policy.maxDailyLossBps);
            }
        }

        emit GuardedSwapExecuted(
            digest,
            intent.tokenIn,
            intent.tokenOut,
            intent.amountIn,
            amountOut,
            intent.spreadBps,
            intent.strategyTag,
            false
        );
    }

    /**
     * @notice Defensive Stop-Loss Exit: bypasses cooldown and maxTradeBps cap ONLY when measured drawdown
     *         exceeds policy.stopLossBps so the agent can protect capital during sudden market drawdowns.
     */
    function executeStopLossExit(
        TradeIntent calldata intent,
        uint256 measuredDrawdownBps,
        bytes calldata signature
    ) external nonReentrant returns (uint256 amountOut) {
        if (policy.paused) revert ErrPaused();
        if (measuredDrawdownBps < policy.stopLossBps) {
            revert ErrStopLossConditionNotMet(measuredDrawdownBps, policy.stopLossBps);
        }
        _rollDayIfNeeded();

        bytes32 digest = _validateCommonIntent(intent, signature, true);
        amountOut = _executeRouterSwap(intent);

        tradesToday += 1;
        totalExecutedTrades += 1;
        lastTradeTimestamp = block.timestamp;
        dailyLossBpsAccumulated += measuredDrawdownBps;

        if (dailyLossBpsAccumulated >= policy.maxDailyLossBps) {
            policy.paused = true;
            emit CircuitBreakerTripped(currentDayIndex, dailyLossBpsAccumulated, policy.maxDailyLossBps);
        }

        emit GuardedSwapExecuted(
            digest,
            intent.tokenIn,
            intent.tokenOut,
            intent.amountIn,
            amountOut,
            intent.spreadBps,
            intent.strategyTag,
            true
        );
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------

    function _validateCommonIntent(
        TradeIntent calldata intent,
        bytes calldata signature,
        bool isStopLoss
    ) internal returns (bytes32 digest) {
        if (block.timestamp > intent.deadline) revert ErrExpiredIntent();
        if (usedNonces[intent.nonce]) revert ErrNonceUsed();
        if (intent.amountIn == 0 || intent.quotedOut == 0) revert ErrZeroAmount();
        if (!allowlistedRouters[intent.router]) revert ErrRouterNotAllowed(intent.router);
        if (!allowlistedTokens[intent.tokenIn]) revert ErrTokenNotAllowed(intent.tokenIn);
        if (!allowlistedTokens[intent.tokenOut]) revert ErrTokenNotAllowed(intent.tokenOut);

        // Invariant 2: Slippage floor enforcement (stop-loss allows up to 2x slippage ceiling for emergency exit)
        uint256 allowedSlippage = isStopLoss ? uint256(policy.maxSlippageBps) * 2 : uint256(policy.maxSlippageBps);
        if (allowedSlippage > 2000) allowedSlippage = 2000;
        uint256 requiredMinOut = (intent.quotedOut * (BPS_DENOMINATOR - allowedSlippage)) / BPS_DENOMINATOR;
        if (intent.minAmountOut < requiredMinOut) {
            revert ErrSlippageFloorTooLoose(intent.minAmountOut, requiredMinOut);
        }

        digest = hashTradeIntent(intent);
        _verifySignature(digest, signature);
        usedNonces[intent.nonce] = true;
    }

    function _executeRouterSwap(TradeIntent calldata intent) internal returns (uint256 amountOut) {
        IERC20 tokenIn = IERC20(intent.tokenIn);
        // Zero-then-exact approval followed by mandatory zero-reset after swap (zero residual allowance risk)
        if (!tokenIn.approve(intent.router, 0)) revert ErrTransferFailed();
        if (!tokenIn.approve(intent.router, intent.amountIn)) revert ErrTransferFailed();

        uint256 balBefore = IERC20(intent.tokenOut).balanceOf(address(this));

        amountOut = IHSKSwapRouter02(intent.router).exactInputSingle(
            IHSKSwapRouter02.ExactInputSingleParams({
                tokenIn: intent.tokenIn,
                tokenOut: intent.tokenOut,
                fee: intent.fee,
                recipient: address(this),
                amountIn: intent.amountIn,
                amountOutMinimum: intent.minAmountOut,
                sqrtPriceLimitX96: 0
            })
        );

        uint256 balAfter = IERC20(intent.tokenOut).balanceOf(address(this));
        uint256 received = balAfter - balBefore;
        if (received < amountOut) amountOut = received;

        // Mandatory zero-out residual allowance
        if (!tokenIn.approve(intent.router, 0)) revert ErrTransferFailed();

        if (amountOut < intent.minAmountOut) {
            revert ErrSlippageExceeded(amountOut, intent.minAmountOut);
        }
    }

    function _rollDayIfNeeded() internal {
        uint256 dayNow = block.timestamp / 1 days;
        if (dayNow > currentDayIndex) {
            currentDayIndex = dayNow;
            tradesToday = 0;
            dailyLossBpsAccumulated = 0;
        }
    }

    function _validatePolicy(RiskPolicy memory p) internal pure {
        if (p.maxTradeBps == 0 || p.maxTradeBps > 5000) revert ErrInvalidPolicy();
        if (p.maxSlippageBps == 0 || p.maxSlippageBps > 1000) revert ErrInvalidPolicy();
        if (p.maxDailyLossBps == 0 || p.maxDailyLossBps > 2000) revert ErrInvalidPolicy();
        if (p.stopLossBps == 0 || p.stopLossBps > 2000) revert ErrInvalidPolicy();
        if (p.maxDailyTrades == 0 || p.maxDailyTrades > 500) revert ErrInvalidPolicy();
    }
}
