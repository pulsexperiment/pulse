/** The Elysium chain and the RPC connection for reads, shared by the launch watch and the engine. */
import { createPublicClient, defineChain, fallback, http, type Chain, type PublicClient } from 'viem';
import { ELYSIUM_CHAIN_ID } from './config.ts';

export function elysium(rpcUrl: string, explorerUrl: string): Chain {
  return defineChain({
    id: ELYSIUM_CHAIN_ID,
    name: 'Elysium',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: 'Elysium explorer', url: explorerUrl } },
  });
}

/**
 * A client that reads from the first RPC that answers, moving to the next when
 * one fails or rate-limits. Calls made together go out as one JSON-RPC batch,
 * so each RPC sees few connections. Refuses an RPC that is another chain.
 */
export async function connect(rpcUrls: string[], explorerUrl: string): Promise<{ chain: Chain; client: PublicClient }> {
  if (!rpcUrls.length) throw new Error('RPC_URL is empty.');
  const chain = elysium(rpcUrls[0], explorerUrl);
  const transport = fallback(
    rpcUrls.map((url) =>
      http(url, {
        // Montra's RPC takes at most 50 calls a batch.
        batch: { batchSize: 40, wait: 25 },
        retryCount: 2,
        retryDelay: 400,
        timeout: 25_000,
      }),
    ),
    { retryCount: 2, retryDelay: 500 },
  );
  const client = createPublicClient({ chain, transport });
  const chainId = await client.getChainId();
  if (chainId !== ELYSIUM_CHAIN_ID) throw new Error(`RPC_URL is chain ${chainId}, not Elysium (${ELYSIUM_CHAIN_ID}).`);
  return { chain, client };
}
