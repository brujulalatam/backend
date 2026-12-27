import { type CanActivate, type ExecutionContext, Injectable, Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError } from '@/answers/api-error';
import { ApiHttpModule } from '@/api-http.module';
import { type AccessPolicy, ApiEndpoint, ApiResource, defineEndpoint, Input, type InputOf, PUBLIC } from '@/endpoints/endpoint';
import { type ApiRequest, bearerToken, setCaller } from '@/endpoints/request';
import { UnavailableActions } from '@/endpoints/unavailable';
import { identifier, PageQuery, pageSchema, text } from '@/fields';
import { RateLimiter } from '@/limits/rate-limiter';
import { ApiDocument } from '@/openapi/api-document';
import { documentationGaps } from '@/openapi/documentation-gaps';
import { resourcesTable } from '@/openapi/resources-table';
import { OPERATION_RECORDER, type OperationEntry } from '@/operations/recorder';
import { setUpApi } from '@/setup';

@Injectable()
class KeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<ApiRequest>();
    if (bearerToken(request) !== 'the-key') throw new ApiError('wallet_session_required');
    setCaller(request, { kind: 'wallet', id: 'GABC' });
    return true;
  }
}

const KEY: AccessPolicy = { description: 'Needs the key.', guards: [KeyGuard], security: 'walletSession', errors: ['wallet_session_required'] };
const Note = z
  .object({ id: z.string().meta({ description: 'Its id.', example: 'n1' }), body: z.string().meta({ description: 'What it says.', example: 'Milk' }) })
  .meta({ id: 'Note' });
const NoteId = z.object({ id: identifier(/^n\d+$/, 'The id of the note.', 'n1') });

const listNotes = defineEndpoint({
  method: 'GET', path: '/', summary: 'List the notes', description: 'Every note, newest first.', access: PUBLIC,
  query: PageQuery, answer: pageSchema(Note), message: 'The notes',
});
const createNote = defineEndpoint({
  method: 'POST', path: '/', summary: 'Write a note', description: 'Saves a note for the caller.', access: KEY, limit: '3/minute',
  body: z.strictObject({ body: text('What it says.', 'Milk', 20) }), answer: Note, success: 'created', message: 'Note saved',
});
const getNote = defineEndpoint({
  method: 'GET', path: '/:id', summary: 'Read a note', description: 'One note by its id, whoever wrote it.', access: PUBLIC,
  params: NoteId, answer: Note, message: 'The note', errors: ['not_found'],
});
const streamNote = defineEndpoint({
  method: 'GET', path: '/:id/text', summary: 'Read only the text', description: 'The text of the note, as plain text.', access: PUBLIC, record: false,
  params: NoteId, raw: { contentType: 'text/plain', description: 'The text.' }, message: 'The text',
});

@UnavailableActions({ update: 'A note does not change: write another one.', remove: 'Notes are kept, whoever wrote them.' })
@ApiResource({ path: 'notes', title: 'Notes', description: 'Short texts.' })
class NotesController {
  @ApiEndpoint(listNotes)
  list(@Input() { query }: InputOf<typeof listNotes>) {
    return { items: [], total: 0, ...query };
  }

  @ApiEndpoint(createNote)
  create(@Input() { body }: InputOf<typeof createNote>) {
    return { id: 'n1', body: body.body };
  }

  @ApiEndpoint(getNote)
  async get(@Input() { params }: InputOf<typeof getNote>) {
    if (params.id === 'n404') throw new ApiError('not_found');
    if (params.id === 'n500') throw new Error('secret detail');
    if (params.id === 'n503') throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    if (params.id === 'n9') return { id: 'n9' };
    return { id: params.id, body: 'Milk' };
  }

  @ApiEndpoint(streamNote)
  read(): string {
    return 'Milk';
  }
}

const recorded: OperationEntry[] = [];

@Module({
  imports: [
    ApiHttpModule.forRoot({ title: 'Notes API', description: 'Notes.', publicUrl: 'https://api.test', clientIpHeader: 'x-real-ip', allowedOrigins: ['https://app.test'], checkAnswers: true }),
  ],
  controllers: [NotesController],
  providers: [{ provide: OPERATION_RECORDER, useValue: { record: (entry: OperationEntry) => recorded.push(entry) } }],
})
class NotesModule {}

describe('the API', () => {
  let app: NestExpressApplication;
  let url: string;
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${url}${path}`, init);
    const body = await response.text();
    return { response, body: (/^[{[]/.test(body) ? JSON.parse(body) : body) as Record<string, unknown> };
  };
  const post = (body: unknown, headers: Record<string, string> = {}) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer the-key', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  beforeAll(async () => {
    const compiled = await Test.createTestingModule({ imports: [NotesModule] }).compile();
    app = compiled.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
    setUpApi(app);
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  afterEach(() => app.get(RateLimiter).reset());
  afterAll(() => app.close());

  it('answers the four fields and nothing else', async () => {
    const { response, body } = await call('/api/v2/notes?limit=5');
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 200, message: 'The notes', code: 'ok', data: { items: [], total: 0, limit: 5, offset: 0 } });
  });

  it('answers 201 when something is created', async () => {
    const { response, body } = await call('/api/v2/notes', post({ body: ' Milk ' }));
    expect(response.status).toBe(201);
    expect(body).toEqual({ status: 201, message: 'Note saved', code: 'created', data: { id: 'n1', body: 'Milk' } });
  });

  it('names every field that is wrong, in one answer', async () => {
    const { response, body } = await call('/api/v2/notes', post({ extra: 1 }));
    expect(response.status).toBe(400);
    expect(body).toMatchObject({ status: 400, code: 'invalid_input' });
    expect((body.data as { errors: unknown }).errors).toEqual([
      { field: 'body', code: 'required', message: 'This field is required' },
      { field: 'extra', code: 'unknown', message: 'This field does not exist' },
    ]);
  });

  it('refuses in the same form a body that is not JSON, an unknown address and a missing session', async () => {
    expect((await call('/api/v2/notes', post('{'))).body).toMatchObject({ status: 400, code: 'invalid_json', data: null });
    expect((await call('/api/v2/nothing')).body).toMatchObject({ status: 404, code: 'route_not_found', data: null });
    expect((await call('/api/v2/notes', post({ body: 'x' }, { authorization: '' }))).body).toMatchObject({ status: 401, code: 'wallet_session_required', data: null });
  });

  it('tells a database that is down from a bug, and never says what happened', async () => {
    expect((await call('/api/v2/notes/n503')).body).toMatchObject({ status: 503, code: 'database_unavailable' });
    const { body } = await call('/api/v2/notes/n500');
    expect(body).toMatchObject({ status: 500, code: 'internal_error', data: null });
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('answers 405 with the reason for an action the resource does not have', async () => {
    for (const method of ['PATCH', 'PUT']) {
      const { response, body } = await call('/api/v2/notes/n1', { method });
      expect(response.status).toBe(405);
      expect(body).toMatchObject({ code: 'action_unavailable', message: 'A note does not change: write another one.' });
      expect(response.headers.get('allow')).toBe('GET');
    }
    expect((await call('/api/v2/notes/n1', { method: 'DELETE' })).body).toMatchObject({ status: 405, message: 'Notes are kept, whoever wrote them.' });
  });

  it('counts the calls of each address and says how long to wait', async () => {
    for (let n = 0; n < 3; n++) expect((await call('/api/v2/notes', post({ body: 'x' }, { 'x-real-ip': '1.1.1.1' }))).response.status).toBe(201);
    const { response, body } = await call('/api/v2/notes', post({ body: 'x' }, { 'x-real-ip': '1.1.1.1' }));
    expect(response.status).toBe(429);
    expect(body).toMatchObject({ code: 'too_many_requests', data: { retry_after_seconds: expect.any(Number) } });
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await call('/api/v2/notes', post({ body: 'x' }, { 'x-real-ip': '2.2.2.2' }))).response.status).toBe(201);
  });

  it('gives every answer an id, or keeps the one it was sent', async () => {
    expect((await call('/api/v2/notes')).response.headers.get('x-request-id')).toMatch(/^[\w-]{36}$/);
    expect((await call('/api/v2/notes', { headers: { 'x-request-id': 'my-own-id-1' } })).response.headers.get('x-request-id')).toBe('my-own-id-1');
    expect((await call('/api/v2/notes', { headers: { 'x-request-id': 'no spaces allowed' } })).response.headers.get('x-request-id')).toMatch(/^[\w-]{36}$/);
  });

  it('records who did what, without what was sent', async () => {
    recorded.length = 0;
    await call('/api/v2/notes', post({ body: 'private text' }, { 'x-request-id': 'recorded-1' }));
    await call('/api/v2/notes/n404');
    await call('/api/v2/notes/n1/text');
    await vi.waitFor(() => expect(recorded).toHaveLength(2));
    expect(recorded[0]).toMatchObject({ requestId: 'recorded-1', operation: 'notes.create', caller: { kind: 'wallet', id: 'GABC' }, target: null, status: 201, code: 'created' });
    expect(recorded[1]).toMatchObject({ operation: 'notes.get', caller: null, target: 'n404', status: 404, code: 'not_found' });
    expect(JSON.stringify(recorded)).not.toContain('private text');
  });

  it('leaves alone an answer that is not the standard one', async () => {
    expect((await call('/api/v2/notes/n1/text')).body).toBe('Milk');
  });

  it('fails in the tests when an answer is not the documented one', async () => {
    expect((await call('/api/v2/notes/n9')).response.status).toBe(500);
  });

  it('writes the contract from the endpoints, without gaps', async () => {
    const { document } = app.get(ApiDocument);
    expect(documentationGaps(document)).toEqual([]);
    expect(Object.keys(document.paths)).toEqual(['/api/v2/notes', '/api/v2/notes/{id}', '/api/v2/notes/{id}/text']);
    expect(Object.keys(document.paths['/api/v2/notes/{id}']!).sort()).toEqual(['delete', 'get', 'patch', 'put']);
    const create = document.paths['/api/v2/notes']!.post!;
    expect(create.security).toEqual([{ walletSession: [] }]);
    expect(Object.keys(create.responses as object)).toEqual(['201', '400', '401', '429', '500']);
    expect(document.components.schemas.Note).toMatchObject({ properties: { id: { example: 'n1' } } });
    expect(resourcesTable(document)).toContain('| `POST /api/v2/notes` | Write a note |');
    expect((await call('/api/docs/openapi.json')).body).toEqual(JSON.parse(JSON.stringify(document)));
  });

  it('notices what the documentation lacks', () => {
    const { document } = app.get(ApiDocument);
    const copy = structuredClone(document);
    copy.components.schemas.Note = { type: 'object', properties: { id: { type: 'string' } } };
    expect(documentationGaps(copy)).toEqual(['Note.id: description', 'Note.id: example']);
  });

  it('serves Swagger UI with its own files', async () => {
    expect((await call('/api/docs')).response.headers.get('content-type')).toContain('text/html');
    expect((await call('/api/docs/assets/swagger-ui.css')).response.headers.get('content-type')).toContain('text/css');
    expect((await call('/api/docs/assets/package.json')).response.status).toBe(404);
  });
});
