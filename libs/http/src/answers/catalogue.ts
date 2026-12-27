/**
 * Every code the API answers with, its HTTP status and the sentence that goes with it. Programs decide and
 * translate by the code; the sentence is for whoever develops against the API. A code is never reused for
 * something else: add one here instead.
 */
export const ERROR_CODES = {
  // --- the request --------------------------------------------------------------------------------------------
  invalid_input: { status: 400, message: 'Some fields are missing or not valid' },
  invalid_json: { status: 400, message: 'The body is not valid JSON' },
  route_not_found: { status: 404, message: 'This address does not exist. See /api/docs' },
  not_found: { status: 404, message: 'It does not exist, or it is not yours' },
  action_unavailable: { status: 405, message: 'This resource does not have this action' },
  body_too_large: { status: 413, message: 'The body is too large' },
  too_many_requests: { status: 429, message: 'Too many requests. Wait before trying again' },
  internal_error: { status: 500, message: 'Something failed on our side' },
  not_configured: { status: 503, message: 'This part is not set up on this server' },
  database_unavailable: { status: 503, message: 'The data could not be read or saved. Try again' },
  network_unavailable: { status: 502, message: 'The Stellar network could not be read. Try again' },
  wrong_front_door: { status: 403, message: 'Requests must come through the front door of the API' },

  // --- who is asking ------------------------------------------------------------------------------------------
  wallet_session_required: { status: 401, message: 'Sign in with your wallet' },
  wallet_session_invalid: { status: 401, message: 'The wallet session is not valid. Sign in again' },
  wallet_session_expired: { status: 401, message: 'The wallet session expired. Renew it or sign in again' },
  wallet_not_approved: { status: 403, message: 'This wallet does not belong to an approved person' },
  wallet_mismatch: { status: 403, message: 'This is about another wallet than the one signed in' },
  github_session_required: { status: 401, message: 'Sign in with GitHub' },
  person_not_approved: { status: 403, message: 'This person is on the waitlist' },
  person_blocked: { status: 403, message: 'This person has no access' },
  admin_required: { status: 403, message: 'Only administrators can do this' },
  bot_key_invalid: { status: 401, message: 'The bot key is missing or not valid' },

  // --- wallet sessions ----------------------------------------------------------------------------------------
  audience_not_allowed: { status: 400, message: 'This site cannot start a session here' },
  sign_in_message_invalid: { status: 401, message: 'The sign-in message is not valid, or it expired' },
  sign_in_message_used: { status: 401, message: 'The sign-in message was already used' },
  wallet_signature_invalid: { status: 403, message: 'The signature does not belong to this wallet' },
  refresh_token_invalid: { status: 401, message: 'The refresh token is not valid. Sign in again' },
  refresh_token_in_use: { status: 409, message: 'Another request just renewed this session' },
  session_expired: { status: 401, message: 'The session reached its maximum age. Sign in again' },
  session_closed: { status: 401, message: 'The session was closed. Sign in again' },

  // --- wallets ------------------------------------------------------------------------------------------------
  funding_unavailable: { status: 409, message: 'This network has no automatic funding' },
  funding_failed: { status: 502, message: 'The network could not fund the account' },
  test_usdc_unavailable: { status: 409, message: 'This network has no test USDC' },
  mint_cooldown: { status: 429, message: 'This wallet got test USDC a moment ago' },

  // --- agents -------------------------------------------------------------------------------------------------
  agent_not_found: { status: 404, message: 'There is no agent with this name' },
  agent_not_yours: { status: 403, message: 'Only the owner of the agent can do this' },
  account_not_found: { status: 404, message: 'The network has no such account' },
  no_agents_for_capabilities: { status: 404, message: 'No agent offers these capabilities' },
  agent_failed: { status: 502, message: 'The agent failed' },
  agent_timeout: { status: 504, message: 'The agent took too long' },
  too_many_capabilities: { status: 413, message: 'Too many capabilities at once' },
  team_too_large: { status: 413, message: 'The team would be too large' },
  task_too_long: { status: 413, message: 'The task is too long' },
  plan_limit_reached: { status: 429, message: 'This person reached the hourly limit of plans' },

  // --- pay per call (x402) ------------------------------------------------------------------------------------
  payment_required: { status: 402, message: 'This call is paid. The quote is in the PAYMENT-REQUIRED header' },
  payment_malformed: { status: 400, message: 'The PAYMENT-SIGNATURE header cannot be read' },
  payment_rejected: { status: 402, message: 'The payment does not cover the quote' },
  payment_failed_on_chain: { status: 402, message: 'The payment failed on the network' },
  payment_unverified: { status: 502, message: 'The payment could not be checked' },
  payer_unknown: { status: 403, message: 'The payment does not say which wallet paid' },
  payer_mismatch: { status: 403, message: 'The payment was made by another wallet than the one signed in' },
  payment_replayed: { status: 403, message: 'This payment was already used' },

  // --- escrows ------------------------------------------------------------------------------------------------
  escrow_not_found: { status: 404, message: 'There is no escrow with this id' },
  escrow_not_on_chain: { status: 409, message: 'The escrow is not on the network yet' },
  escrow_unreadable: { status: 502, message: 'The escrow could not be read from the network' },
  escrow_not_yours: { status: 403, message: 'Another wallet funded this escrow' },
  escrow_wrong_agent: { status: 403, message: 'The escrow does not pay the expected account' },
  escrow_closed: { status: 409, message: 'The escrow is not open' },
  escrow_underfunded: { status: 402, message: 'The escrow holds less than the price' },
  escrow_deadline_too_close: { status: 409, message: 'The escrow ends before the work could be done' },
  escrow_already_used: { status: 409, message: 'The escrow already paid for another call' },
  escrow_wrong_signer: { status: 403, message: 'Another party signs this step' },
  deposit_invalid: { status: 400, message: 'The signed transaction is not the expected deposit' },
  task_id_in_use: { status: 409, message: 'This task id is already in use' },
  contract_refused: { status: 409, message: 'The contract refuses this step' },
  transaction_not_built: { status: 502, message: 'The transaction could not be prepared' },
  transaction_not_sent: { status: 502, message: 'The transaction could not be sent' },
  transaction_failed: { status: 502, message: 'The network refused the transaction' },
  delivery_not_found: { status: 404, message: 'There is no delivery yet' },
  attestation_unreadable: { status: 502, message: 'The attestation could not be read from the network' },

  // --- payments (Trustless Work) ------------------------------------------------------------------------------
  payment_not_found: { status: 404, message: 'There is no payment with this id, or it is not yours' },
  agent_unavailable: { status: 404, message: 'This agent is not taking work' },
  agent_cannot_receive: { status: 409, message: 'The account of the agent cannot hold USDC' },
  wallet_has_role: { status: 409, message: 'This wallet already has another role in the payment' },
  insufficient_usdc: { status: 409, message: 'The wallet does not have enough USDC' },
  wrong_state: { status: 409, message: 'It is not at the step this needs' },
  busy: { status: 409, message: 'It is being updated. Try again in a moment' },
  already_started: { status: 409, message: 'The agent already started' },
  deadline_passed: { status: 409, message: 'The time to deliver is over' },
  invalid_split: { status: 400, message: 'The split is larger than what the payment holds' },
  terms_changed: { status: 409, message: 'The contract does not hold what was agreed' },
  unknown_transaction: { status: 400, message: 'This transaction was not prepared here' },
  not_signed: { status: 400, message: 'The transaction is not signed' },
  unexpected_transaction: { status: 502, message: 'The provider prepared something else than what was asked for' },
  transaction_refused: { status: 502, message: 'The transaction was not sent' },
  unconfirmed: { status: 504, message: 'The network has not confirmed the transaction yet' },
  provider_error: { status: 502, message: 'The payment provider refused the step' },
  provider_busy: { status: 503, message: 'Too many payments at once. Try again in a minute' },

  // --- code review --------------------------------------------------------------------------------------------
  ticket_invalid: { status: 400, message: 'The ticket belongs to another browser and was revoked' },
  ticket_expired: { status: 401, message: 'The ticket was used or expired' },
  person_is_admin: { status: 409, message: 'The access of an administrator does not change here' },
  repository_not_found: { status: 404, message: 'You cannot see this repository, or Lyzard is not installed there' },
  repository_read_only: { status: 403, message: 'This needs write access to the repository' },
  installation_not_approved: { status: 403, message: 'Lyzard was not installed there by an approved person' },
  branch_not_found: { status: 404, message: 'The repository has no such branch' },
  report_not_found: { status: 404, message: 'There is no report with this id' },
  report_not_done: { status: 409, message: 'The report is not finished' },
  finding_not_found: { status: 404, message: 'The report has no such finding' },
  fix_not_found: { status: 404, message: 'There is no fix with this id' },
  nothing_to_fix: { status: 409, message: 'A fix already covers this' },
  choice_unavailable: { status: 409, message: 'A newer result replaced this option' },
  github_unavailable: { status: 502, message: 'GitHub does not answer' },

  // --- the bot and GitHub's deliveries ------------------------------------------------------------------------
  user_token_not_found: { status: 404, message: 'This person has no GitHub token to use' },
  lease_lost: { status: 409, message: 'The job belongs to another worker now' },
  id_mismatch: { status: 400, message: 'The id of the address and the one of the body are different' },
  report_finished: { status: 409, message: 'The report is finished and does not change' },
  fix_finished: { status: 409, message: 'The fix is finished and does not change' },
  repository_mismatch: { status: 409, message: 'It belongs to another repository' },
  revision_mismatch: { status: 409, message: 'Somebody saved a newer version' },
  webhook_signature_invalid: { status: 401, message: 'The signature of the delivery is not valid' },
  webhook_invalid: { status: 400, message: 'The delivery is not complete or cannot be read' },
} as const satisfies Record<string, { status: number; message: string }>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** What any request can get, before it reaches an endpoint or whatever the endpoint is. No endpoint lists them. */
export const ERRORS_ANYWHERE: readonly ErrorCode[] = [
  'route_not_found',
  'action_unavailable',
  'invalid_json',
  'body_too_large',
  'database_unavailable',
  'network_unavailable',
  'wrong_front_door',
];

/** The codes of an answer that went well. */
export const SUCCESS_CODES = {
  ok: { status: 200 },
  created: { status: 201 },
  /** Taken note of: the work goes on after the answer. */
  accepted: { status: 202 },
} as const;

export type SuccessCode = keyof typeof SUCCESS_CODES;
