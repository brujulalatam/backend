/** `config.ErrConfigInvalid`. */
export class ConfigInvalidError extends Error {
  constructor() {
    super('invalid configuration');
    this.name = 'ConfigInvalidError';
  }
}

/** `config.ErrMutuallyExclusive`. */
export class MutuallyExclusiveError extends Error {
  constructor() {
    super('mutually exclusive options specified');
    this.name = 'MutuallyExclusiveError';
  }
}

/** `config.ConfigError`: a validation error on one field of `.drun.yaml`. */
export class ConfigError extends Error {
  constructor(
    readonly field: string,
    readonly detail: string,
  ) {
    super(`config error in ${field}: ${detail}`);
    this.name = 'ConfigError';
  }
}
