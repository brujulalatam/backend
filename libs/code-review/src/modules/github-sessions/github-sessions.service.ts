import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { AccessStore } from '@/access/access.store';
import { deriveSessionKeys, hashToken, randomToken, safeEqual, seal, type SessionKeys, unseal } from '@/auth/crypto';
import { GrantsStore } from '@/auth/grants.store';
import { safeReturnTo } from '@/auth/return-to';
import { type RedeemedTicket, sessionSeconds, SessionsStore } from '@/auth/sessions.store';
import type { CodeReviewConfig } from '@/config';
import { parseCookies, serializeCookie } from '@/cookies';
import type { WebGitHub } from '@/github/web-github';
import type { CallbackQuery, OAuthState, Redirect } from '@/modules/github-sessions/github-sessions.interfaces';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';

export const OAUTH_COOKIE = 'cr_oauth';
export const OAUTH_SECONDS = 10 * 60;
/** Only the callback reads the cookie, and its address does not change. */
const COOKIE_PATH = '/v1/code-review/auth';
export const CALLBACK_PATH = '/v1/code-review/auth/github/callback';
const MAX_CODE = 200;

/**
 * The GitHub App's OAuth client lives here: the person's GitHub token stays encrypted in Postgres, and the
 * dashboard gets an opaque session through a ticket that works once.
 */
@Injectable()
export class GitHubSessionsService {
  private readonly logger = new Logger('GitHubSessions');
  private readonly keys: SessionKeys | null;
  private readonly secure: boolean;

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
   * To GitHub's authorize page. The ticket this ends with only works together with `nonce`, which the dashboard
   * keeps in its own cookie: a sign-in link that somebody else started cannot sign this browser in.
   */
  start(nonce: string, returnTo?: string): Redirect {
    const { github, keys } = this.configured();
    const oauth: OAuthState = { state: randomToken(24), returnTo: safeReturnTo(returnTo), nonceHash: hashToken(nonce) };
    return { location: github.authorizeUrl(oauth.state), cookie: this.cookie(seal(oauth, keys.cookie, OAUTH_SECONDS), OAUTH_SECONDS) };
  }

  /** Back to the dashboard with a ticket, or with a notice when GitHub or the browser did not bring what was asked for. */
  async finish(query: CallbackQuery, cookies: string | undefined): Promise<Redirect> {
    const { keys } = this.configured();
    const sealed = parseCookies(cookies).get(OAUTH_COOKIE);
    const oauth = sealed ? unseal<OAuthState>(sealed, keys.cookie) : null;
    const { code = '', state = '' } = query;
    const expected = oauth && typeof oauth.nonceHash === 'string' && code && code.length <= MAX_CODE && safeEqual(state, oauth.state);
    const ticket = expected ? await this.ticket(code, oauth.nonceHash).catch((error: Error) => this.failed(error)) : null;
    const cookie = this.cookie('', 0);
    if (!oauth || !ticket) return { location: `${this.config.dashboardUrl}/code-review?notice=sign-in-failed`, cookie };
    const target = new URL(`${this.config.dashboardUrl}/code-review/auth/complete`);
    target.searchParams.set('ticket', ticket);
    target.searchParams.set('returnTo', safeReturnTo(oauth.returnTo));
    return { location: target.toString(), cookie };
  }

  async redeem(ticket: string, nonce: string): Promise<RedeemedTicket> {
    this.configured();
    const outcome = await this.sessions.redeem(ticket, nonce);
    if (outcome.status === 'wrong-nonce') {
      this.logger.warn("a sign-in ticket came with another browser's nonce; it was revoked");
      throw new ApiError('ticket_invalid');
    }
    if (outcome.status !== 'redeemed') throw new ApiError('ticket_expired');
    return { token: outcome.token, expiresAt: outcome.expiresAt, user: outcome.user };
  }

  async close(sessionId: string): Promise<{ closed: true }> {
    await this.sessions.revoke(sessionId);
    return { closed: true };
  }

  private async ticket(code: string, nonceHash: string): Promise<string> {
    const { github, keys } = this.configured();
    const grant = await github.exchangeCode(code);
    const user = await github.user(grant.token);
    // First sign-in: on the waitlist until an administrator approves them.
    await this.access.register(user);
    // Lets Lyzard open the pull requests this person asks for as them, also after this session ends.
    await this.grants.save(user, grant, keys);
    const ticket = await this.sessions.create(user, grant.token, sessionSeconds(grant.expiresIn), keys, nonceHash);
    this.logger.log(`signed in: ${user.login}`);
    return ticket;
  }

  private failed(error: Error): null {
    this.logger.warn(`sign in failed: ${error.message}`);
    return null;
  }

  private configured(): { github: WebGitHub; keys: SessionKeys } {
    if (!this.github || !this.keys) throw new ApiError('not_configured');
    return { github: this.github, keys: this.keys };
  }

  private cookie(value: string, maxAge: number): string {
    return serializeCookie(OAUTH_COOKIE, value, { maxAge, secure: this.secure, path: COOKIE_PATH });
  }
}
