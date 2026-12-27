import { loadMarketplaceSettings } from '@/marketplace/config/settings';
import { TaskStore } from '@/marketplace/store/task-store';
import { X402Service } from '@/marketplace/x402/x402.service';
import { BASE_ENV, FakeChain } from '@test/support/app';
import { memPool } from '@test/support/db';

/** The payment gate alone, on a fake chain and an empty store. */
export function x402Unit(env: Record<string, string | undefined> = {}) {
  const settings = loadMarketplaceSettings({ ...BASE_ENV, ...env });
  const chain = new FakeChain(settings);
  const store = new TaskStore(memPool());
  return { settings, chain, store, x402: new X402Service(chain, store, settings) };
}

/** Base64 of a JSON value, as a `PAYMENT-SIGNATURE` header carries it. */
export const header = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64');
