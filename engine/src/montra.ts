/**
 * Montra's contracts on Elysium, read through its registry, plus the ABIs the
 * engine uses. The ABIs come from Montra's own web app; none of these
 * contracts are verified on the explorer.
 */
import {
  getAddress,
  parseAbi,
  parseAbiItem,
  stringToHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';

export const registryAbi = parseAbi([
  'function get(bytes32 key) view returns (address)',
  'function hooks() view returns (address[])',
]);

export const launchedEvent = parseAbiItem(
  'event TokenLaunched(address indexed token, address indexed creator, bytes32 indexed poolId, uint256 configId, address quote, bool quoteIsCurrency0, uint256 supply, int24 startTick, address feeRecipient, bool feeLocked, uint256 firstBuyIn, uint256 firstBuyOut)',
);

/** Uniswap v4 PoolManager swap event. Amounts are from the trader's side: negative is paid in. */
export const swapEvent = parseAbiItem(
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
);

export const hookAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function poolKey(bytes32 poolId) view returns (PoolKey)',
  'function recipientOf(bytes32 poolId) view returns (address)',
  'function claim(bytes32 poolId, address to) returns (uint256 amount)',
  // What a buy pays now, in pips (1,000,000 is 100%): the pool's fee, or more inside a launch's anti-snipe window.
  'function currentBuyFeeRate(bytes32 poolId) view returns (uint256)',
]);

export const lensAbi = parseAbi([
  'function creatorClaimable(address hook, bytes32 poolId) view returns (uint256)',
  'function feeBreakdown(address hook, bytes32 poolId) view returns (uint24 total, uint24 lp, uint24 protocol, uint24 creator, uint256 effectiveTotal)',
]);

export const routerAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct ExactIn { PoolKey key; bool zeroForOne; uint128 amountIn; uint128 minAmountOut; address recipient; uint256 deadline; }',
  'function quoteExactIn(PoolKey key, bool zeroForOne, uint128 amountIn) returns (uint256)',
  'function swapExactIn(ExactIn s) payable returns (uint256 amountOut)',
  'error Expired(uint256 deadline)',
  'error IncorrectValue()',
  'error QuoteResult(uint256 amountOut)',
  // The buy would deliver less than its minimum: the price moved since the quote.
  'error TooLittleReceived(uint256 amountOut, uint256 minAmountOut)',
]);

export const tokenAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function burn(uint256 value)',
]);

/** Emitted by the hook when the creator side is paid out. */
export const claimedEvent = parseAbiItem('event CreatorFeesClaimed(bytes32 indexed poolId, address indexed to, uint256 amount)');

export const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

/** Where tokens go to be out of circulation for good without lowering the supply. */
export const DEAD_ADDRESS: Address = '0x000000000000000000000000000000000000dEaD';

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface MontraContracts {
  router: Address;
  lens: Address;
  factory: Address;
  poolManager: Address;
  hooks: readonly Address[];
}

export interface Launch {
  poolId: Hex;
  creator: Address;
  quoteIsCurrency0: boolean;
  supply: bigint;
  startTick: number;
  block: bigint;
}

export interface Pool {
  launch: Launch;
  hook: Address;
  key: PoolKey;
  /** Direction of a HYPE to token swap. */
  buyZeroForOne: boolean;
}

/** The widest log query Montra's RPC answers when it names a contract and an indexed topic. */
export const LOG_WINDOW = 100_000n;

const registryKey = (name: string): Hex => stringToHex(name, { size: 32 });

export async function resolveContracts(client: PublicClient, registry: Address): Promise<MontraContracts> {
  const get = (name: string) =>
    client.readContract({ address: registry, abi: registryAbi, functionName: 'get', args: [registryKey(name)] });
  const [router, lens, factory, poolManager, hooks] = await Promise.all([
    get('router'),
    get('lens'),
    get('factory'),
    get('poolManager'),
    client.readContract({ address: registry, abi: registryAbi, functionName: 'hooks' }),
  ]);
  return { router, lens, factory, poolManager, hooks };
}

/** Finds the launch event for a token, and the hook and pool key behind it. */
export async function findPool(
  client: PublicClient,
  contracts: MontraContracts,
  token: Address,
  fromBlock: bigint,
  poolIdOverride: Hex | null,
): Promise<Pool> {
  // Montra's RPC answers at most 100,000 blocks a log query, so read in windows from the start block.
  const head = await client.getBlockNumber();
  let log;
  for (let from = fromBlock; from <= head && !log; from += LOG_WINDOW) {
    const to = from + LOG_WINDOW - 1n < head ? from + LOG_WINDOW - 1n : head;
    const logs = await client.getLogs({
      address: contracts.factory,
      event: launchedEvent,
      args: poolIdOverride ? { token, poolId: poolIdOverride } : { token },
      fromBlock: from,
      toBlock: to,
    });
    log = logs[0];
  }
  if (!log || !log.args.poolId || !log.args.creator) {
    throw new Error(`No Montra launch found for ${token}. Check TOKEN_ADDRESS, or START_BLOCK if it is set.`);
  }
  if (log.args.quote !== '0x0000000000000000000000000000000000000000') {
    throw new Error(`${token} is quoted in ${log.args.quote}, not HYPE. The engine only handles HYPE launches.`);
  }

  const launch: Launch = {
    poolId: log.args.poolId,
    creator: getAddress(log.args.creator),
    quoteIsCurrency0: log.args.quoteIsCurrency0 ?? true,
    supply: log.args.supply ?? 0n,
    startTick: log.args.startTick ?? 0,
    block: log.blockNumber,
  };

  // The registry may list more than one hook; the pool belongs to the one that knows it.
  for (const hook of contracts.hooks) {
    try {
      const key = await client.readContract({
        address: hook,
        abi: hookAbi,
        functionName: 'poolKey',
        args: [launch.poolId],
      });
      return { launch, hook, key, buyZeroForOne: launch.quoteIsCurrency0 };
    } catch {
      // Not this hook.
    }
  }
  throw new Error(`None of Montra's hooks knows pool ${launch.poolId}.`);
}

/**
 * Token price in HYPE from a Uniswap v4 sqrtPriceX96. The pool price is
 * currency1 per currency0, so it is inverted when HYPE is currency0.
 */
export function priceFromSqrt(sqrtPriceX96: bigint, quoteIsCurrency0: boolean): number {
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  const oneForZero = ratio * ratio;
  if (oneForZero === 0) return 0;
  return quoteIsCurrency0 ? 1 / oneForZero : oneForZero;
}

/** Token price in HYPE at a tick, for a pool that has not traded yet. */
export function priceFromTick(tick: number, quoteIsCurrency0: boolean): number {
  const oneForZero = 1.0001 ** tick;
  return quoteIsCurrency0 ? 1 / oneForZero : oneForZero;
}
