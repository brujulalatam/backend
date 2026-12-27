import { defineEndpoint, PUBLIC } from '@brujula/http';
import { StatusSchema } from '@/modules/status/status.schemas';

export const STATUS = {
  path: 'status',
  title: 'Status',
  description: 'Whether the API and what it depends on work, for people and for monitoring.',
};

export const getStatus = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See how the service is',
  description: 'The network, what can be paid with, and the account that pays the fees. Read at most every 15 seconds; for liveness alone use `GET /healthz`.',
  access: PUBLIC,
  answer: StatusSchema,
  message: 'The status',
});

export const getMetrics = defineEndpoint({
  method: 'GET',
  path: '/metrics',
  summary: 'The status as Prometheus metrics',
  description: 'The same reading as `GET /api/v2/status`, in the text format Prometheus collects.',
  access: PUBLIC,
  raw: {
    contentType: 'text/plain; version=0.0.4; charset=utf-8',
    description: 'Three gauges, each with the network as its label.',
    example: 'stellar_horizon_up{network="testnet"} 1\n',
  },
  message: 'The metrics',
});
