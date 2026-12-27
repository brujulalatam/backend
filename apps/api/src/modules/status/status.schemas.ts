import { doc, link } from '@brujula/http';
import { z } from 'zod';
import type { ServiceStatus } from '@/modules/status/status.interfaces';

export const StatusSchema = z
  .object({
    network: doc(z.string(), 'The Stellar network it works on: `testnet` or `public`.', 'testnet'),
    horizon_url: link('The Horizon it reads.', 'https://horizon-testnet.stellar.org'),
    horizon_reachable: doc(z.boolean(), 'Whether that Horizon answers.'),
    payments: doc(
      z.object({
        trustless_work: doc(z.boolean(), 'Whether `/api/v2/payments` takes payments.'),
        escrow_v2: doc(z.boolean(), 'Whether `/api/v2/escrows` has its contract.'),
        x402: doc(z.boolean(), 'Whether paid calls charge. Without it they still need an approved wallet.'),
      }),
      'The ways to pay that are on.',
    ),
    orchestrator: doc(
      z.object({
        configured: doc(z.boolean(), 'Whether this server has it.'),
        public_key: doc(z.string().nullable(), 'Its address.', 'GA4MSFIESBX3LU7Q23VFE2X25532KX3M2OIREOJDYCHTI6KAMT75NMAZ'),
        xlm_balance: doc(z.number().nullable(), 'The XLM it has for fees, or null when it could not be read.', 118.42),
        min_balance_xlm: doc(z.number(), 'Below this it needs XLM.', 5),
        low_balance: doc(z.boolean(), 'Whether it needs XLM.'),
      }),
      'The account that pays the network fees of what the server sends.',
    ),
  })
  .meta({ id: 'ServiceStatus' }) satisfies z.ZodType<ServiceStatus>;
