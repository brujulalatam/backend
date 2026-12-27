import { afterEach, describe, expect, it } from 'vitest';
import { FIX, projectReport, REPORT, repository, reviewApi, type ReviewApi } from '@test/repositories';

const REPORTS = '/api/v2/repositories/Acme/App/reports';
const FIXES = `${REPORTS}/${REPORT}/fixes`;

describe('reports', () => {
  let api: ReviewApi;
  afterEach(() => api.close());

  const ask = (body: unknown, headers = {}) => api.call(`POST ${REPORTS}`, { ...api.ana, body, headers });
  const fix = (body: unknown = {}) => api.call(`POST ${FIXES}`, { ...api.ana, body });

  it('lists the reports of a repository and shows one with its record and its fixes', async () => {
    api = await reviewApi();
    expect((await api.call(`GET ${REPORTS}`, api.ana)).data).toMatchObject({ total: 1, items: [{ id: REPORT }] });
    expect((await api.call(`GET ${REPORTS}/${REPORT}`, api.ana)).data).toMatchObject({ report: { id: REPORT }, anchor: 'verified', fixes: [{ id: FIX }] });
    expect(await api.call(`GET ${REPORTS}/20261221000000000-ffffff`, api.ana)).toMatchObject({ status: 404, code: 'report_not_found' });
    expect(await api.call(`GET ${REPORTS}/nope`, api.ana)).toMatchObject({ status: 400, data: { errors: [{ field: 'id' }] } });
    expect(await api.call(`GET /api/v2/repositories/Evil/App/reports`, api.ana)).toMatchObject({ status: 404, code: 'repository_not_found' });
  });

  it('starts a report of a branch, in the language of the browser unless told', async () => {
    api = await reviewApi();
    const answer = await ask({ branch: 'develop' }, { 'accept-language': 'es-AR,es;q=0.9' });
    expect(answer).toMatchObject({ status: 202, code: 'accepted', data: { branch: 'develop', language: 'es', status: 'queued' } });
    expect((await ask({ branch: 'main', language: 'en' }, { 'accept-language': 'es' })).data).toMatchObject({ language: 'en' });
    expect((await ask({ branch: 'main' })).data).toMatchObject({ language: 'en' });
    expect(api.newReports[0]).toEqual({ owner: 'Acme', repo: 'App', branch: 'develop', language: 'es', requestedBy: 'ana', installationId: 42 });
    expect(api.jobs[0]).toEqual({ type: 'repo.project', serialKey: 'project:acme/app', maxAttempts: 1, payload: { installationId: 42, reportId: REPORT } });
  });

  it('answers with the report that is already running', async () => {
    api = await reviewApi({ active: projectReport({ status: 'running', result: null }) });
    expect(await ask({ branch: 'main' })).toMatchObject({ status: 202, data: { id: REPORT, status: 'running' } });
    expect(api.jobs).toHaveLength(0);
  });

  it('refuses a branch that is not there', async () => {
    api = await reviewApi();
    expect(await ask({ branch: 'gone' })).toMatchObject({ status: 404, code: 'branch_not_found' });
    expect(await ask({})).toMatchObject({ status: 400, data: { errors: [{ field: 'branch' }] } });
  });

  it('starts nothing without write access, or where nobody approved installed Lyzard', async () => {
    for (const [options, code] of [
      [{ repos: [repository({ canWrite: false })] }, 'repository_read_only'],
      [{ enabled: [9] }, 'installation_not_approved'],
    ] as const) {
      api = await reviewApi({ ...options, repos: 'repos' in options ? [...options.repos] : undefined, enabled: 'enabled' in options ? [...options.enabled] : undefined });
      expect(await ask({ branch: 'main' })).toMatchObject({ status: 403, code });
      expect(await fix()).toMatchObject({ status: 403, code });
      expect(api.jobs).toHaveLength(0);
      expect(api.fixRequests).toHaveLength(0);
      if (code === 'repository_read_only') await api.close();
    }
  });

  it('queues one job per fix, of a finding or of all of them', async () => {
    api = await reviewApi();
    expect(await fix({ findingId: 'f2' })).toMatchObject({ status: 202, data: { id: FIX, scope: 'finding', findingIds: ['f2'] } });
    expect((await fix()).data).toMatchObject({ scope: 'all', findingIds: ['f1', 'f2'] });
    expect(api.fixRequests.map(({ request }) => request)).toEqual([{ scope: 'finding', findingId: 'f2' }, { scope: 'all' }]);
    expect(api.fixRequests[0]).toMatchObject({ requestedBy: 'ana', installationId: 42 });
    const job = { type: 'repo.fix', serialKey: 'fix:acme/app', maxAttempts: 1, payload: { installationId: 42, fixId: FIX } };
    expect(api.jobs).toEqual([job, job]);
  });

  it('fixes only a finding of a finished report', async () => {
    api = await reviewApi();
    expect(await fix({ findingId: 'nope' })).toMatchObject({ status: 404, code: 'finding_not_found' });
    expect(await api.call(`POST ${REPORTS}/20261221000000000-ffffff/fixes`, { ...api.ana, body: {} })).toMatchObject({ status: 404, code: 'report_not_found' });
    await api.close();
    api = await reviewApi({ report: projectReport({ status: 'running', result: null }) });
    expect(await fix()).toMatchObject({ status: 409, code: 'report_not_done' });
    expect(api.jobs).toHaveLength(0);
  });

  it('carries the pick of a person, and says when it is no longer there', async () => {
    api = await reviewApi();
    await fix({ findingId: 'f2', option: 2, fromFix: FIX });
    await fix({ findingId: 'f2', apply: true, fromFix: FIX });
    expect(api.fixRequests.map(({ request }) => request)).toEqual([
      { scope: 'finding', findingId: 'f2', pick: { option: 2, fromFix: FIX } },
      { scope: 'finding', findingId: 'f2', pick: { apply: true, fromFix: FIX } },
    ]);
    for (const half of [{ option: 1 }, { findingId: 'f2', option: 1 }, { findingId: 'f2', option: 1, apply: true, fromFix: FIX }, { fromFix: FIX }, { option: 4, findingId: 'f2', fromFix: FIX }]) {
      expect(await fix(half)).toMatchObject({ status: 400, code: 'invalid_input' });
    }
    await api.close();
    api = await reviewApi({ nothingToFix: true });
    expect(await fix({ findingId: 'f2', apply: true, fromFix: FIX })).toMatchObject({ status: 409, code: 'choice_unavailable' });
    expect(await fix()).toMatchObject({ status: 409, code: 'nothing_to_fix' });
    expect(api.jobs).toHaveLength(0);
  });

  it('lists the fixes and shows one', async () => {
    api = await reviewApi();
    expect((await api.call(`GET ${FIXES}`, api.ana)).data).toMatchObject({ total: 1, items: [{ id: FIX }] });
    expect((await api.call(`GET ${FIXES}/${FIX}`, api.ana)).data).toMatchObject({ id: FIX, reportId: REPORT });
    expect(await api.call(`GET ${FIXES}/20261221000001000-ffffff`, api.ana)).toMatchObject({ status: 404, code: 'fix_not_found' });
  });
});
