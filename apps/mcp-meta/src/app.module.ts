import { Module } from '@nestjs/common';
import { HealthController } from '@/health/health.controller';

/** mcp-meta: tool registry, A2A and MCP endpoints, pod supervisor (port of the Go service). */
@Module({ controllers: [HealthController] })
export class AppModule {}
