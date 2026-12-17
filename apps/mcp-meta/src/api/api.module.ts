import { Module, type DynamicModule } from '@nestjs/common';
import { ApiCore } from '@/api/api-core';
import { A2AController } from '@/api/controllers/a2a.controller';
import { AdminController } from '@/api/controllers/admin.controller';
import { HealthController } from '@/api/controllers/health.controller';
import { MarketplaceController } from '@/api/controllers/marketplace.controller';
import { McpController } from '@/api/controllers/mcp.controller';
import { ToolsController } from '@/api/controllers/tools.controller';
import { GoChainMiddleware } from '@/api/go-chain.middleware';

/** The REST API + MCP-over-HTTP + A2A surface of mcp-meta (Go: internal/api). */
@Module({})
export class ApiModule {
  static forRoot(core: ApiCore): DynamicModule {
    return {
      module: ApiModule,
      controllers: [HealthController, ToolsController, McpController, AdminController, A2AController, MarketplaceController],
      providers: [{ provide: ApiCore, useValue: core }, GoChainMiddleware],
      exports: [ApiCore, GoChainMiddleware],
    };
  }
}
