import { Body, Controller, Get, HttpCode, Inject, Logger, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { CodeReviewConfig } from '@/config';
import { type SessionKeys, deriveSessionKeys, randomToken, safeEqual, seal, unseal } from '@/auth/crypto';
import { RateLimiter } from '@/auth/rate-limit';
import { safeReturnTo } from '@/auth/return-to';
import { SessionGuard } from '@/auth/session.guard';
import { type RedeemedTicket, SessionsStore, sessionSeconds } from '@/auth/sessions.store';
import { ApiError, notConfigured, unauthorized } from '@/errors';
import type { WebGitHub } from '@/github/web-github';
import { type ApiRequest, type ApiResponse, clientIp, parseCookies, serializeCookie } from '@/http';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';
import { parse } from '@/validation';

/** The OAuth state cookie, scoped to the sign-in routes of the API host. */
export const OAUTH_COOKIE = 'cr_oauth';
export const OAUTH_SECONDS = 10 * 60;
const COOKIE_PATH = '/v1/code-review/auth';
export const CALLBACK_PATH = '/v1/code-review/auth/github/callback';

interface OAuthState {
  state: string;
  returnTo: string;
}

const TicketSchema = z.object({ ticket: z.string().min(1).max(200) });

/**
 * GitHub sign-in for the dashboard (Contract B): the GitHub App's OAuth client lives here, the user's
 * GitHub token stays encrypted in Postgres, and the dashboard gets an opaque bearer token through a
 * one-time ticket.
 */
@Controller('v1/code-review/auth')
export class CodeReviewAuthController {
  private readonly logger = new Logger('CodeReviewAuth');
  private readonly keys: SessionKeys | null;
  private readonly secure: boolean;
  /** Sign-in redirects and callbacks per address. */
  private readonly signInLimit = new RateLimiter(20, 60_000);
  /** Ticket redemptions per address. */
  private readonly ticketLimit = new RateLimiter(30, 60_000);

  constructor(
    @Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig,
    @Inject(WEB_GITHUB) private readonly github: WebGitHub | null,
    private readonly sessions: SessionsStore,
  ) {
    this.keys = config.sessionSecret ? deriveSessionKeys(config.sessionSecret) : null;
    this.secure = config.publicUrl.startsWith('https:');
  }

  /** 302 to GitHub's authorize page; `returnTo` must be a local dashboard path. */
  @Get('github')
  start(@Query('returnTo') returnTo: string | undefined, @Req() request: ApiRequest, @Res() response: ApiResponse): void {
    this.limit(this.signInLimit, request);
    const { github, keys } = this.configured();
    const oauth: OAuthState = { state: randomToken(24), returnTo: safeReturnTo(returnTo) };
    response.setHeader('set-cookie', this.cookie(seal(oauth, keys.cookie, OAUTH_SECONDS), OAUTH_SECONDS));
    response.setHeader('cache-control', 'no-store');
    response.redirect(302, github.authorizeUrl(oauth.state));
  }

  /** Exchanges the code, stores the session and sends the browser back to the dashboard with a ticket. */
  @Get('github/callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Req() request: ApiRequest,
    @Res() response: ApiResponse,
  ): Promise<void> {
    this.limit(this.signInLimit, request);
    const { github, keys } = this.configured();
    const sealed = parseCookies(request.headers.cookie).get(OAUTH_COOKIE);
    const oauth = sealed ? unseal<OAuthState>(sealed, keys.cookie) : null;
    response.setHeader('set-cookie', this.cookie('', 0));
    response.setHeader('cache-control', 'no-store');
    const failed = `${this.config.dashboardUrl}/code-review?notice=sign-in-failed`;
    if (!oauth || typeof code !== 'string' || typeof state !== 'string' || !code || code.length > 200 || !safeEqual(state, oauth.state)) {
      response.redirect(303, failed);
      return;
    }
    try {
      const grant = await github.exchangeCode(code);
      const user = await github.user(grant.token);
      const ticket = await this.sessions.create(user, grant.token, sessionSeconds(grant.expiresIn), keys);
      const target = new URL(`${this.config.dashboardUrl}/code-review/auth/complete`);
      target.searchParams.set('ticket', ticket);
      target.searchParams.set('returnTo', safeReturnTo(oauth.returnTo));
      this.logger.log(`signed in: ${user.login}`);
      response.redirect(303, target.toString());
    } catch (error) {
      this.logger.warn(`sign in failed: ${(error as Error).message}`);
      response.redirect(303, failed);
    }
  }

  /** The dashboard server trades the ticket for the session token (once, within 60 seconds). */
  @Post('ticket')
  @HttpCode(200)
  async ticket(@Body() body: unknown, @Req() request: ApiRequest): Promise<RedeemedTicket> {
    this.limit(this.ticketLimit, request);
    this.configured();
    const redeemed = await this.sessions.redeem(parse(TicketSchema, body).ticket);
    if (!redeemed) throw unauthorized();
    return redeemed;
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async logout(@Req() request: ApiRequest): Promise<void> {
    if (request.codeReview) await this.sessions.revoke(request.codeReview.sessionId);
  }

  private configured(): { github: WebGitHub; keys: SessionKeys } {
    if (!this.github || !this.keys) throw notConfigured();
    return { github: this.github, keys: this.keys };
  }

  private limit(limiter: RateLimiter, request: ApiRequest): void {
    if (!limiter.hit(clientIp(request))) throw new ApiError(429, 'rate-limited');
  }

  private cookie(value: string, maxAge: number): string {
    return serializeCookie(OAUTH_COOKIE, value, { maxAge, secure: this.secure, path: COOKIE_PATH });
  }
}
