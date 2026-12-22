import { Controller, HttpCode, Post, Req, UseFilters } from '@nestjs/common';
import { AccessService } from '@brujula/code-review';
import type { Request } from 'express';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { validateBody } from '@/marketplace/http/validation';
import { bearerToken } from '@/marketplace/pm/pm.service';

const LinkWalletSchema = { wallet_token: { type: 'str' } } as const;

/** Ties the wallet that pays to the approved person behind it. */
@Controller('api')
@UseFilters(DetailExceptionFilter)
export class AccessController {
  constructor(
    private readonly access: AccessService,
    private readonly auth: WalletAuthService,
  ) {}

  /** `Authorization: Bearer <GitHub session>` and the wallet's own session token: control of both is proven. */
  @Post('access/wallet')
  @HttpCode(200)
  async linkWallet(@Req() req: Request): Promise<{ wallet: string }> {
    const person = await this.access.person(bearerToken(req));
    if (!person) throw new HttpError(401, 'Sign in with GitHub');
    if (person.status !== 'approved') throw new HttpError(403, 'not-approved');
    const wallet = this.auth.verifyBearer(validateBody(LinkWalletSchema, req.body).wallet_token);
    await this.access.linkWallet(person.user.id, wallet);
    return { wallet };
  }
}
