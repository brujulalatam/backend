import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import type { NextFunction, Request, Response } from 'express';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';

/**
 * Behind Azure Front Door (`AZURE_FDID`), only what came through it is answered. The bot calls from inside the
 * network, and GitHub's own addresses are not under `/api/v2`.
 */
@Injectable()
export class FrontDoor implements NestMiddleware {
  constructor(@Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings) {}

  use(request: Request, _response: Response, next: NextFunction): void {
    const { azureFdid } = this.settings;
    const guarded = request.originalUrl.startsWith('/api/v2/') && !request.originalUrl.startsWith('/api/v2/bot/');
    if (azureFdid && guarded && request.header('x-azure-fdid')?.trim() !== azureFdid) throw new ApiError('wrong_front_door');
    next();
  }
}
