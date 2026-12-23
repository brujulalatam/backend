import type { WebPull, WebRepo, WebUser } from '@/types';

export interface TokenGrant {
  token: string;
  /** Seconds until the token expires, when GitHub says. */
  expiresIn: number | null;
  /** Renews the token once; only when the App's user tokens expire. */
  refreshToken?: string | null;
  refreshExpiresIn?: number | null;
}

/** GitHub as the signed-in user sees it. The real one is `GitHubWeb`; tests use a fake. */
export interface WebGitHub {
  authorizeUrl(state: string): string;
  exchangeCode(code: string): Promise<TokenGrant>;
  /** Trades a refresh token (good once) for a new grant. */
  refresh(refreshToken: string): Promise<TokenGrant>;
  user(token: string): Promise<WebUser>;
  /** Repositories where the App is installed and the user has access, with the user's permission. */
  repositories(token: string): Promise<WebRepo[]>;
  branches(token: string, repo: WebRepo): Promise<string[]>;
  pullRequests(token: string, repo: WebRepo): Promise<WebPull[]>;
}

/** GitHub gave no token: it `refused` the code or refresh token, or it could not answer. */
export class OAuthError extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
  }
}

/** GitHub answered with an error status (401 means the user's token expired or was revoked). */
export class GitHubStatusError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`GitHub answered ${status} for ${path}`);
  }
}

/** Errors that mean the code or refresh token itself is no good, not that GitHub or our settings are. */
const REFUSALS = new Set(['bad_verification_code', 'bad_refresh_token', 'unverified_user_email']);

const API = 'https://api.github.com';
const REPOSITORY_CACHE_MS = 60_000;
const MAX_INSTALLATIONS = 20;
const MAX_REPOSITORIES = 300;
const MAX_BRANCH_PAGES = 10;

interface RawRepo {
  name: string;
  owner: { login: string };
  private: boolean;
  archived?: boolean;
  description?: string | null;
  default_branch?: string;
  html_url: string;
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean };
}

interface RawPull {
  number: number;
  title: string;
  user: { login: string } | null;
  head: { ref: string };
  draft?: boolean;
  updated_at: string;
  html_url: string;
}

/**
 * GitHub through the App's OAuth client: users sign in with user-to-server tokens, and every repository
 * comes from the App's installations the user can access, so the dashboard only shows repositories
 * where Lyzard is installed and the user already has access. Everything is read with the user's own
 * token: the backend never holds the App's private key.
 */
export class GitHubWeb implements WebGitHub {
  private readonly cache = new Map<string, { at: number; repos: WebRepo[] }>();

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly callbackUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  authorizeUrl(state: string): string {
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', this.callbackUrl);
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'false');
    return url.toString();
  }

  exchangeCode(code: string): Promise<TokenGrant> {
    return this.grant({ code, redirect_uri: this.callbackUrl });
  }

  refresh(refreshToken: string): Promise<TokenGrant> {
    return this.grant({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  private async grant(params: Record<string, string>): Promise<TokenGrant> {
    const response = await this.fetcher('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: this.clientId, client_secret: this.clientSecret, ...params }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
      refresh_token_expires_in?: number;
      error?: string;
    };
    if (!response.ok || !data.access_token) throw new OAuthError(data.error ?? `GitHub answered ${response.status}`, REFUSALS.has(data.error ?? ''));
    return {
      token: data.access_token,
      expiresIn: typeof data.expires_in === 'number' ? data.expires_in : null,
      refreshToken: data.refresh_token ?? null,
      refreshExpiresIn: typeof data.refresh_token_expires_in === 'number' ? data.refresh_token_expires_in : null,
    };
  }

  async user(token: string): Promise<WebUser> {
    const data = await this.get<{ id: number; login: string; name: string | null; avatar_url: string }>(token, '/user');
    return { id: Number(data.id), login: data.login, name: data.name ?? null, avatarUrl: data.avatar_url };
  }

  async repositories(token: string): Promise<WebRepo[]> {
    const cached = this.cache.get(token);
    if (cached && Date.now() - cached.at < REPOSITORY_CACHE_MS) return cached.repos;

    const repos: WebRepo[] = [];
    const { installations } = await this.get<{ installations: Array<{ id: number }> }>(token, `/user/installations?per_page=${MAX_INSTALLATIONS}`);
    for (const installation of installations) {
      const list: RawRepo[] = [];
      for (let page = 1; list.length < MAX_REPOSITORIES; page += 1) {
        const data = await this.get<{ repositories: RawRepo[] }>(token, `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`);
        list.push(...data.repositories);
        if (data.repositories.length < 100) break;
      }
      for (const repo of list.slice(0, MAX_REPOSITORIES)) {
        const permissions = repo.permissions;
        repos.push({
          installationId: Number(installation.id),
          owner: repo.owner.login,
          name: repo.name,
          private: repo.private,
          archived: repo.archived ?? false,
          description: repo.description ?? null,
          defaultBranch: repo.default_branch ?? 'main',
          canWrite: Boolean(permissions?.admin || permissions?.maintain || permissions?.push),
          htmlUrl: repo.html_url,
        });
      }
    }
    repos.sort((a, b) => `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`));
    const now = Date.now();
    for (const [key, entry] of this.cache) if (now - entry.at > REPOSITORY_CACHE_MS) this.cache.delete(key);
    this.cache.set(token, { at: now, repos });
    return repos;
  }

  async branches(token: string, repo: WebRepo): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1; page <= MAX_BRANCH_PAGES; page += 1) {
      const data = await this.get<Array<{ name: string }>>(token, `${repoPath(repo)}/branches?per_page=100&page=${page}`);
      names.push(...data.map((branch) => branch.name));
      if (data.length < 100) break;
    }
    // The default branch first, the rest alphabetically.
    return [repo.defaultBranch, ...names.filter((name) => name !== repo.defaultBranch).sort()];
  }

  async pullRequests(token: string, repo: WebRepo): Promise<WebPull[]> {
    const data = await this.get<RawPull[]>(token, `${repoPath(repo)}/pulls?state=open&sort=updated&direction=desc&per_page=50`);
    return data.map((pull) => ({
      number: pull.number,
      title: pull.title,
      author: pull.user?.login ?? 'ghost',
      headRef: pull.head.ref,
      draft: pull.draft ?? false,
      updatedAt: pull.updated_at,
      htmlUrl: pull.html_url,
    }));
  }

  private async get<T>(token: string, path: string): Promise<T> {
    const response = await this.fetcher(`${API}${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'brujula-code-review',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new GitHubStatusError(response.status, path.split('?')[0]!);
    return (await response.json()) as T;
  }
}

const repoPath = (repo: Pick<WebRepo, 'owner' | 'name'>): string => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

/** The repository with this name among the user's, compared case-insensitively. */
export function findRepo(repos: readonly WebRepo[], owner: string, name: string): WebRepo | null {
  return repos.find((repo) => repo.owner.toLowerCase() === owner.toLowerCase() && repo.name.toLowerCase() === name.toLowerCase()) ?? null;
}
