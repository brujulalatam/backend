/** Injection token of the module's settings (`CodeReviewConfig`). */
export const CODE_REVIEW_CONFIG = Symbol('CODE_REVIEW_CONFIG');

/** Injection token of GitHub as seen with a user's token (`WebGitHub`). */
export const WEB_GITHUB = Symbol('WEB_GITHUB');

/** Injection token of the read-only Stellar record reader (`RecordReader | null`). */
export const RECORD_READER = Symbol('RECORD_READER');
