/** How the API is set up. */
export interface ApiOptions {
  title: string;
  /** What the first page of the documentation says. Markdown. */
  description: string;
  /** Where the API is published, for the documentation. */
  publicUrl: string;
  /** The header with the caller's address that the proxy in front always overwrites, such as `X-Real-IP`. */
  clientIpHeader: string;
  /** Origins a browser may call from. */
  allowedOrigins: string[];
  /** Check every answer against its documented schema and fail when it differs. For tests. */
  checkAnswers?: boolean;
}

export const API_OPTIONS = Symbol('API_OPTIONS');
