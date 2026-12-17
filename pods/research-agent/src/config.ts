/** Environment, read once at startup like the original module-level constants. */
export const API_KEY = process.env.OPENROUTER_API_KEY ?? '';
export const LLM_BASE_URL = process.env.LLM_BASE_URL ?? 'https://openrouter.ai/api/v1';
export const MODEL = process.env.LLM_MODEL ?? 'google/gemini-2.0-flash-001';
