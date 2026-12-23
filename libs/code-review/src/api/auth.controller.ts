import { Body, Controller, Get, HttpCode, Inject, Logger, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AccessStore } from '@/access/access.store';
import type { CodeReviewConfig } from '@/config';
import { type SessionKeys, deriveSessionKeys, hashToken, randomToken, safeEqual, seal, unseal } from '@/auth/crypto';
import { RateLimiter } from '@/auth/rate-limit';
import { GrantsStore } from '@/auth/grants.store';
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
  /** SHA-256 of the nonce the dashboard set in its own httpOnly cookie when it started sign-in. */
  nonceHash: string;
}

/** At least 32 random bytes, base64url. */
export const NONCE = /^[A-Za-z0-9_-]{43,256}$/;

const TicketSchema = z.object({ ticket: z.string().min(1).max(200), nonce: z.string().min(1).max(256) });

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
    private readonly access: AccessStore,
    private readonly grants: GrantsStore,
  ) {
    this.keys = config.sessionSecret ? deriveSessionKeys(config.sessionSecret) : null;
    this.secure = config.publicUrl.startsWith('https:');
  }

  /**
   * 302 to GitHub's authorize page. `returnTo` must be a local dashboard path. `nonce` (base64url, at
   * least 32 random bytes) is set by the dashboard in its own httpOnly cookie before it redirects here;
   * the ticket this sign-in ends with only works together with it, so a sign-in link someone else
   * started cannot sign this browser in (login CSRF).
   */
  @Get('github')
  start(
    @Query('returnTo') returnTo: string | undefined,
    @Query('nonce') nonce: string | undefined,
    @Req() request: ApiRequest,
    @Res() response: ApiResponse,
  ): void {
    this.limit(this.signInLimit, request);
    const { github, keys } = this.configured();
    if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw new ApiError(400, 'invalid-nonce');
    const oauth: OAuthState = { state: randomToken(24), returnTo: safeReturnTo(returnTo), nonceHash: hashToken(nonce) };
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
    if (
      !oauth ||
      typeof oauth.nonceHash !== 'string' ||
      typeof code !== 'string' ||
      typeof state !== 'string' ||
      !code ||
      code.length > 200 ||
      !safeEqual(state, oauth.state)
    ) {
      response.redirect(303, failed);
      return;
    }
    try {
      const grant = await github.exchangeCode(code);
      const user = await github.user(grant.token);
      // First sign-in: on the waitlist until an admin approves them.
      await this.access.register(user);
      // Lets Lyzard open the pull requests this person asks for as them, also after this session ends.
      await this.grants.save(user, grant, keys);
      const ticket = await this.sessions.create(user, grant.token, sessionSeconds(grant.expiresIn), keys, oauth.nonceHash);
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

  /**
   * The dashboard server trades the ticket, with the nonce from its cookie, for the session token (once,
   * within 60 seconds). Unknown, used or expired: 401. Another browser's nonce: 400 `invalid-ticket`,
   * and the ticket is used up.
   */
  @Post('ticket')
  @HttpCode(200)
  async ticket(@Body() body: unknown, @Req() request: ApiRequest): Promise<RedeemedTicket> {
    this.limit(this.ticketLimit, request);
    this.configured();
    const { ticket, nonce } = parse(TicketSchema, body);
    const outcome = await this.sessions.redeem(ticket, nonce);
    if (outcome.status === 'wrong-nonce') {
      this.logger.warn('a sign-in ticket was redeemed with another browser\'s nonce; it was revoked');
      throw new ApiError(400, 'invalid-ticket');
    }
    if (outcome.status !== 'redeemed') throw unauthorized();
    return { token: outcome.token, expiresAt: outcome.expiresAt, user: outcome.user };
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
