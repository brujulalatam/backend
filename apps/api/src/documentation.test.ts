import { readFileSync, writeFileSync } from 'node:fs';
import { PG_POOL } from '@brujula/database';
import { ApiDocument, documentationGaps, ERROR_CODES, type ErrorCode, ERRORS_ANYWHERE, errorsOf, resourcesTable } from '@brujula/http';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '@/app.module';
import { BASE_ENV } from '@test/support/app';
import { memPool } from '@test/support/db';

const GUIDE = new URL('../../../docs/API_V2.md', import.meta.url);

describe('the documentation of the API', () => {
  let app: TestingModule;
  let api: ApiDocument;

  beforeAll(async () => {
    for (const [key, value] of Object.entries(BASE_ENV)) vi.stubEnv(key, value);
    const config = { port: 0, databaseUrl: 'postgres://nowhere', publicUrl: 'https://api.test', allowedOrigins: [], clientIpHeader: '' };
    app = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] })
      .overrideProvider(PG_POOL)
      .useValue(memPool())
      .compile();
    api = app.get(ApiDocument);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('says what every endpoint does, takes and answers', () => {
    expect(documentationGaps(api.document)).toEqual([]);
  });

  it('has every code of the catalogue in some endpoint', () => {
    const used = new Set([...ERRORS_ANYWHERE, ...api.resources().flatMap(({ endpoints }) => endpoints.flatMap(({ endpoint }) => errorsOf(endpoint)))]);
    expect((Object.keys(ERROR_CODES) as ErrorCode[]).filter((code) => !used.has(code))).toEqual([]);
  });

  it('gives every resource its whole CRUD, or the reason why not', () => {
    const missing = api.resources().flatMap(({ resource, endpoints, unavailable }) => {
      if (resource.root || /^bot(\/|$)/.test(resource.path)) return [];
      const verbs = new Set([...endpoints.map(({ endpoint }) => endpoint.method as string), ...unavailable.flatMap(({ verbs: refused }) => refused)]);
      const absent = [['GET'], ['POST'], ['PUT', 'PATCH'], ['DELETE']].filter((group) => !group.some((verb) => verbs.has(verb)));
      return absent.map((group) => `${resource.path}: ${group[0]}`);
    });
    expect(missing).toEqual([]);
  });

  it('has its addresses listed in docs/API_V2.md', () => {
    const guide = readFileSync(GUIDE, 'utf8').replaceAll('\r\n', '\n');
    const table = `<!-- resources -->\n\n${resourcesTable(api.document)}\n\n<!-- /resources -->`;
    const current = guide.replace(/<!-- resources -->[\s\S]*<!-- \/resources -->/, () => table);
    if (process.env.UPDATE_DOCS) writeFileSync(GUIDE, current);
    else expect(guide, 'run it with UPDATE_DOCS=1 to write the table again').toBe(current);
  });
});
