import { type CodeReviewConfig, loadCodeReviewConfig } from '@/config';

export const BOT_KEY = 'bot-api-key-0123456789';
export const WEBHOOK_SECRET = 'webhook-secret';

export function testConfig(overrides: Partial<CodeReviewConfig> = {}): CodeReviewConfig {
  return {
    ...loadCodeReviewConfig({
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      BOT_API_KEY: BOT_KEY,
      GITHUB_CLIENT_ID: 'Iv1.client',
      GITHUB_CLIENT_SECRET: 'client-secret',
      CODE_REVIEW_SESSION_SECRET: 'session-secret-0123456789',
      DASHBOARD_URL: 'https://app.example',
      API_PUBLIC_URL: 'https://api.example',
    }),
    ...overrides,
  };
}
