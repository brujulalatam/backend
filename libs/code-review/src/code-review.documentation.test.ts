import { ApiDocument, documentationGaps } from '@brujula/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApi, type TestApi } from '@test/app';

describe('the documentation of the code review API', () => {
  let api: TestApi;
  beforeAll(async () => {
    api = await testApi();
  });
  afterAll(() => api.close());

  it('explains every endpoint, every field and every answer', () => {
    expect(documentationGaps(api.app.get(ApiDocument).document)).toEqual([]);
  });
});
