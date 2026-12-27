import { afterEach, describe, expect, it } from 'vitest';
import { REPORT_ID } from '@/reports/report';
import { reviewApi, type ReviewApi, repository } from '@test/repositories';

const LIST = 'GET /api/v2/repositories';
const APP = '/api/v2/repositories/Acme/App';

describe('repositories', () => {
  let api: ReviewApi;
  afterEach(() => api.close());

  it('finds a repository among those of the person, whatever the case', async () => {
    api = await reviewApi();
    const { status, data } = await api.call<{ repo: { name: string } }>('GET /api/v2/repositories/acme/app', api.ana);
    expect(status).toBe(200);
    expect(data.repo.name).toBe('App');
  });

  it('does not find one the person cannot see, or without Lyzard', async () => {
    api = await reviewApi();
    expect(await api.call('GET /api/v2/repositories/acme/other', api.ana)).toMatchObject({ status: 404, code: 'repository_not_found' });
    expect(await api.call('GET /api/v2/repositories/evil/app', api.ana)).toMatchObject({ status: 404, code: 'repository_not_found' });
  });

  it('lists a page of them with the link to install Lyzard', async () => {
    api = await reviewApi({ repos: [repository(), repository({ name: 'Web' }), repository({ name: 'Zeta' })] });
    const { data } = await api.call<{ items: { name: string }[] }>(`${LIST}?limit=2&offset=1`, api.ana);
    expect(data).toMatchObject({ total: 3, limit: 2, offset: 1, appSlug: 'lyzard-dev', installUrl: 'https://github.com/apps/lyzard-dev/installations/new' });
    expect(data.items.map((repo) => repo.name)).toEqual(['Web', 'Zeta']);
  });

  it('shows the branches, the open pull requests and what Lyzard said about them', async () => {
    api = await reviewApi();
    const { data } = await api.call(`GET ${APP}`, api.ana);
    expect(data).toMatchObject({
      branches: ['main', 'develop'],
      maxContextChars: 1_200_000,
      pulls: [{ number: 7, lyzard: { openFindings: { major: 1 } } }],
      reports: [{ status: 'done' }],
    });
    expect((data.reports as { id: string }[])[0]!.id).toMatch(REPORT_ID);
  });

  it('is only for approved people', async () => {
    api = await reviewApi({ status: 'pending' });
    expect(await api.call(LIST, api.ana)).toMatchObject({ status: 403, code: 'person_not_approved' });
    expect(await api.call(LIST)).toMatchObject({ status: 401, code: 'github_session_required' });
  });

  it('queues the review the bot expects', async () => {
    api = await reviewApi();
    expect(await api.call(`POST /api/v2/repositories/acme/app/pulls/7/reviews`, api.ana)).toMatchObject({
      status: 202,
      code: 'accepted',
      data: { owner: 'Acme', repo: 'App', number: 7, status: 'queued' },
    });
    expect(api.jobs).toEqual([
      {
        type: 'pr.review-request',
        serialKey: 'acme/app#7',
        coalesce: 'manual-review',
        maxAttempts: 3,
        payload: { installationId: 42, pr: { owner: 'Acme', repo: 'App', number: 7 }, request: { requestedBy: 'ana', source: 'web' } },
      },
    ]);
  });

  it('needs write access, and an installation of somebody approved, to ask for a review', async () => {
    api = await reviewApi({ repos: [repository({ canWrite: false })] });
    expect(await api.call(`POST ${APP}/pulls/7/reviews`, api.ana)).toMatchObject({ status: 403, code: 'repository_read_only' });
    await api.close();
    api = await reviewApi({ enabled: [9] });
    expect(await api.call(`POST ${APP}/pulls/7/reviews`, api.ana)).toMatchObject({ status: 403, code: 'installation_not_approved' });
    expect(api.jobs).toHaveLength(0);
    // Reading stays open: it costs nothing.
    expect((await api.call(`GET ${APP}`, api.ana)).status).toBe(200);
  });

  it('ends the session when GitHub refuses the token of the person', async () => {
    api = await reviewApi({ fail: 401 });
    expect(await api.call(LIST, api.ana)).toMatchObject({ status: 401, code: 'github_session_required' });
    expect(api.revoked).toEqual(['session-1']);
  });

  it('says so when GitHub does not answer', async () => {
    api = await reviewApi({ fail: 500 });
    expect(await api.call(LIST, api.ana)).toMatchObject({ status: 502, code: 'github_unavailable' });
    expect(api.revoked).toEqual([]);
  });
});
