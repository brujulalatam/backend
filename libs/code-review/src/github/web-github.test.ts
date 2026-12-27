import { describe, expect, it } from 'vitest';
import { GitHubStatusError, GitHubWeb } from '@/github/web-github';
import type { WebRepo } from '@/types';

describe('GitHubWeb', () => {
  const answers = new Map<string, unknown>();
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const key = String(url).replace('https://api.github.com', '');
    calls.push({ url: key, auth: new Headers(init?.headers).get('authorization') });
    if (!answers.has(key)) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(answers.get(key)), { status: 200 });
  }) as typeof fetch;
  const github = new GitHubWeb('Iv1.client', 'secret', 'https://api.example/v1/code-review/auth/github/callback', fetcher);

  it('lists installed repositories with the user\'s permission', async () => {
    answers.set('/user/installations?per_page=20', { installations: [{ id: 5 }] });
    answers.set('/user/installations/5/repositories?per_page=100&page=1', {
      repositories: [
        { name: 'b', owner: { login: 'acme' }, private: false, html_url: 'u', permissions: { pull: true } },
        { name: 'a', owner: { login: 'acme' }, private: true, html_url: 'u', default_branch: 'trunk', permissions: { maintain: true } },
      ],
    });
    const repos = await github.repositories('ghu_token');
    expect(repos.map((r) => [r.name, r.canWrite, r.defaultBranch, r.installationId])).toEqual([
      ['a', true, 'trunk', 5],
      ['b', false, 'main', 5],
    ]);
    expect(calls.every((call) => call.auth === 'Bearer ghu_token')).toBe(true);
  });

  it('puts the default branch first', async () => {
    answers.set('/repos/acme/a/branches?per_page=100&page=1', [{ name: 'zeta' }, { name: 'trunk' }, { name: 'alpha' }]);
    expect(await github.branches('ghu_token', { owner: 'acme', name: 'a', defaultBranch: 'trunk' } as WebRepo)).toEqual(['trunk', 'alpha', 'zeta']);
  });

  it('reports GitHub\'s status', async () => {
    const error = await github.pullRequests('ghu_token', { owner: 'acme', name: 'missing' } as WebRepo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubStatusError);
    expect((error as GitHubStatusError).status).toBe(404);
  });

  it('renews a token, and tells a refusal from an outage', async () => {
    const sent: unknown[] = [];
    const answering = (status: number, body: unknown) =>
      new GitHubWeb('Iv1.client', 'secret', 'https://api.example/cb', (async (_url: string | URL, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch);
    const grant = { access_token: 'ghu_2', expires_in: 28_800, refresh_token: 'ghr_2', refresh_token_expires_in: 15_897_600 };
    expect(await answering(200, grant).refresh('ghr_1')).toEqual({ token: 'ghu_2', expiresIn: 28_800, refreshToken: 'ghr_2', refreshExpiresIn: 15_897_600 });
    expect(sent[0]).toEqual({ client_id: 'Iv1.client', client_secret: 'secret', grant_type: 'refresh_token', refresh_token: 'ghr_1' });
    await expect(answering(200, { error: 'bad_refresh_token' }).refresh('ghr_1')).rejects.toMatchObject({ refused: true });
    await expect(answering(502, {}).refresh('ghr_1')).rejects.toMatchObject({ refused: false });
  });

  it('builds the authorize URL with the backend callback', () => {
    const url = new URL(github.authorizeUrl('state-1'));
    expect(url.origin).toBe('https://github.com');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example/v1/code-review/auth/github/callback');
    expect(url.searchParams.get('state')).toBe('state-1');
  });
});
