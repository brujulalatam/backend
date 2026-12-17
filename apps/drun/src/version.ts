/** Build information (Go `cli.version`, `cli.commit`, `cli.buildDate`, set by ldflags in Go). */
export const version = process.env.DRUN_VERSION ?? 'dev';
export const commit = process.env.DRUN_COMMIT ?? 'none';
export const buildDate = process.env.DRUN_BUILD_DATE ?? 'unknown';

export interface BuildInfo {
  version: string;
  commit: string;
  buildDate: string;
}

export function getVersion(): string {
  return version;
}

export function getBuildInfo(): BuildInfo {
  return { version, commit, buildDate };
}

/** The root command's `Version` field: `dev (commit: none, built: unknown)`. */
export function versionString(): string {
  return `${version} (commit: ${commit}, built: ${buildDate})`;
}
