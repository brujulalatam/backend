/** What the sign-in keeps in its own cookie while the person is on GitHub. */
export interface OAuthState {
  state: string;
  returnTo: string;
  /** SHA-256 of the nonce the dashboard set in its own httpOnly cookie when it started the sign-in. */
  nonceHash: string;
}

/** Where to send the browser, and the cookie to leave in it. */
export interface Redirect {
  location: string;
  cookie: string;
}

/** What GitHub sends back to the callback. */
export interface CallbackQuery {
  code?: string;
  state?: string;
}
