import type { ExecutionContext } from '@nestjs/common';
import { type CodeReviewConfig, loadCodeReviewConfig } from '@/config';
import type { ApiRequest } from '@/http';

export function testConfig(overrides: Partial<CodeReviewConfig> = {}): CodeReviewConfig {
  return {
    ...loadCodeReviewConfig({
      GITHUB_WEBHOOK_SECRET: 'webhook-secret',
      BOT_API_KEY: 'bot-api-key-0123456789',
      GITHUB_CLIENT_ID: 'Iv1.client',
      GITHUB_CLIENT_SECRET: 'client-secret',
      CODE_REVIEW_SESSION_SECRET: 'session-secret-0123456789',
      DASHBOARD_URL: 'https://app.example',
      API_PUBLIC_URL: 'https://api.example',
    }),
    ...overrides,
  };
}

export function fakeRequest(headers: Record<string, string> = {}, extra: Partial<ApiRequest> = {}): ApiRequest {
  return { headers, socket: { remoteAddress: '10.0.0.1' }, ...extra } as unknown as ApiRequest;
}

export function httpContext(request: ApiRequest): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
}

/** The `{ error }` code and status of a thrown `ApiError`. */
export async function errorOf(run: () => unknown): Promise<{ status: number; code: string }> {
  try {
    await run();
  } catch (error) {
    const typed = error as { getStatus?: () => number; code?: string };
    return { status: typed.getStatus?.() ?? 0, code: typed.code ?? String(error) };
  }
  throw new Error('expected an error');
}
