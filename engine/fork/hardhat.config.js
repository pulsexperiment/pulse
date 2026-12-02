/**
 * A local fork of Elysium, for running real pulses with a throwaway key and
 * play money (../scripts/forktest.ts). Nothing here touches the real chain.
 *
 *   cd engine/fork && npm install && npm run node      (leave it running)
 *   cd engine && npm run forktest                      (in another terminal)
 *
 * FORK_BLOCK pins the block, so what the fork reads from the real chain is
 * cached and read once. Without it the fork follows the chain's head.
 *
 * FORK_HARDFORK=prague runs the fork at Elysium's current rules. The wallet
 * tests (forkwallet, forklaunch) need that: under them a wallet an app has
 * turned into a delegated smart account behaves as it does on the real chain.
 */
const forking = { url: process.env.FORK_FROM || 'https://rpc.montramarkets.xyz' };
if (process.env.FORK_BLOCK) forking.blockNumber = Number(process.env.FORK_BLOCK);

const hardfork = process.env.FORK_HARDFORK || 'cancun';

module.exports = {
  solidity: '0.8.26',
  networks: {
    hardhat: {
      chainId: 99901,
      hardfork,
      forking,
      chains: { 99901: { hardforkHistory: { [hardfork]: 0 } } },
      mining: { auto: true },
    },
  },
};
