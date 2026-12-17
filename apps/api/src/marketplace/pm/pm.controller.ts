import { Controller, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PmService, readJsonBody } from '@/marketplace/pm/pm.service';

/** `POST /api/pm`, answered entirely by `PmService` with the Next.js route's bodies. */
@Controller('api')
export class PmController {
  constructor(private readonly pm: PmService) {}

  @Post('pm')
  async pmRoute(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.pm.handle(req, res, () => readJsonBody(req));
  }
}
