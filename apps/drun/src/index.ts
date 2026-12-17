/**
 * Library entry point of `@brujula/drun` (the CLI entry is `main.ts`). It exposes the runtime
 * API that mcp-meta used from Go's `drun/runtime` package, plus the config loader and the
 * Docker client.
 */
export * from '@/runtime/public';
export { newClient, RuntimeClient, type ClientOptions } from '@/runtime/client';
export { Detector, RuntimeNotFoundError, RuntimeType, type DetectOptions, type Runtime } from '@/runtime/detect';
export { DockerApiError, DockerClient, isErrNotFound } from '@/runtime/docker-client';
export { Config, newConfig } from '@/config/config';
export { Loader, withConfigPath, withEnvLookup } from '@/config/loader';
export { runCli } from '@/cli/bootstrap';
