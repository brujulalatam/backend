import type { StellarNetwork } from '@/marketplace/config/settings';

/** Pages of stellar.expert, where anyone can check what the API says. */
export function explorer(network: StellarNetwork) {
  const base = `https://stellar.expert/explorer/${network}`;
  return {
    tx: (hash: string) => `${base}/tx/${hash}`,
    contract: (id: string) => `${base}/contract/${id}`,
  };
}
