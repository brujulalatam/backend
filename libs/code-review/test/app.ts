import 'reflect-metadata';
import { Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { DatabaseModule } from '@brujula/database';
import { type Answer, ApiHttpModule, OPERATION_RECORDER, type OperationEntry, RateLimiter, setUpApi } from '@brujula/http';
import type pg from 'pg';
import type { Person } from '@/access/access.service';
import { AccessService } from '@/access/access.service';
import { CodeReviewModule } from '@/code-review.module';
import type { CodeReviewConfig } from '@/config';
import { CODE_REVIEW_CONFIG, WEB_GITHUB } from '@/tokens';
import { testConfig } from '@test/helpers';
import { PG_POOL } from '@brujula/database';

export interface CallOptions {
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
}

export interface Called<T> extends Answer<T> {
  headers: Headers;
  /** The whole body as it came. */
  text: string;
}

export interface TestApi {
  app: NestExpressApplication;
  recorded: OperationEntry[];
  /** One call: `'POST /api/v2/…'`. Redirects are not followed. */
  call<T = Record<string, unknown>>(what: string, options?: CallOptions): Promise<Called<T>>;
  close(): Promise<void>;
}

export interface TestApiOptions {
  config?: Partial<CodeReviewConfig>;
  /** Without one, nothing may reach the database. */
  pool?: pg.Pool;
  github?: unknown;
  /** People by their session token. Without it, sessions are looked up for real. */
  people?: Record<string, Person>;
  /** Other providers to replace. */
  replace?: Array<[token: unknown, value: unknown]>;
}

/** The code review API on a free port, with every answer checked against its documentation. */
export async function testApi(options: TestApiOptions = {}): Promise<TestApi> {
  process.env.CODE_REVIEW_SCHEDULER = 'off';
  const recorded: OperationEntry[] = [];
  @Module({
    imports: [
      ApiHttpModule.forRoot({
        title: 'Code review',
        description: 'Tests.',
        publicUrl: 'https://api.example',
        clientIpHeader: 'x-real-ip',
        allowedOrigins: ['https://app.example'],
        checkAnswers: true,
      }),
      DatabaseModule.forRoot({ url: 'postgres://nobody@127.0.0.1:1/none' }),
      CodeReviewModule,
    ],
    providers: [{ provide: OPERATION_RECORDER, useValue: { record: (entry: OperationEntry) => recorded.push(entry) } }],
  })
  class TestModule {}

  const config = testConfig(options.config);
  const builder = Test.createTestingModule({ imports: [TestModule] }).overrideProvider(CODE_REVIEW_CONFIG).useValue(config);
  // The pool belongs to the test that made it: closing this app must not end it.
  if (options.pool) builder.overrideProvider(PG_POOL).useValue(Object.assign(Object.create(options.pool) as pg.Pool, { end: async () => undefined }));
  if (options.github !== undefined) builder.overrideProvider(WEB_GITHUB).useValue(options.github);
  for (const [token, value] of options.replace ?? []) builder.overrideProvider(token).useValue(value);
  const app = (await builder.compile()).createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  setUpApi(app);
  const { people } = options;
  if (people) {
    Object.assign(app.get(AccessService), { person: async (token?: string | null) => people[token ?? ''] ?? null });
  }
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

  return {
    app,
    recorded,
    async call<T>(what: string, { body, token, headers = {} }: CallOptions = {}) {
      const [method, path] = what.split(' ') as [string, string];
      const response = await fetch(`${base}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
      const text = await response.text();
      const answer = (text.startsWith('{') ? JSON.parse(text) : { status: response.status, code: '', message: '', data: null }) as Answer<T>;
      return { ...answer, status: response.status, headers: response.headers, text };
    },
    async close() {
      app.get(RateLimiter).reset();
      await app.close();
    },
  };
}

/** Somebody who signed in, for `people`. */
export function person(id: number, login: string, status: Person['status'] = 'approved'): Person {
  const user = { id, login, name: null, avatarUrl: `https://avatars.example/${id}` };
  return { user, status, session: { sessionId: `session-${id}`, user, githubToken: `ghu_${login}` } };
}
