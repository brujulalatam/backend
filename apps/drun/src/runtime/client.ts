import Docker from 'dockerode';
import { wrapError } from '@/common/errors';
import { DockerClient, dockerOptionsForHost } from '@/runtime/docker-client';
import { Detector, type DetectOptions, type Runtime } from '@/runtime/detect';

export interface ClientOptions {
  /** Use this runtime instead of detecting one. */
  runtime?: Runtime;
  /** Pin the Docker API version (`client.WithVersion`). */
  apiVersion?: string;
  detectOptions?: DetectOptions;
}

/** Go `runtime.Client`: a Docker client bound to a detected runtime. */
export class RuntimeClient extends DockerClient {
  constructor(
    api: Docker,
    readonly runtime: Runtime,
  ) {
    super(api, runtime.host);
  }

  /** Go code passed `client.Client` (the embedded SDK client) around; here it is the client itself. */
  get client(): DockerClient {
    return this;
  }
}

/** Detects a runtime (unless given), connects and pings it. */
export async function newClient(options: ClientOptions = {}, signal?: AbortSignal): Promise<RuntimeClient> {
  const runtime = options.runtime ?? (await new Detector(options.detectOptions).detect(signal));

  let dockerOptions: Docker.DockerOptions;
  try {
    dockerOptions = dockerOptionsForHost(runtime.host);
  } catch (err) {
    throw wrapError('failed to create docker client', err);
  }
  if (options.apiVersion) {
    dockerOptions.version = options.apiVersion.startsWith('v') ? options.apiVersion : `v${options.apiVersion}`;
  }

  const client = new RuntimeClient(new Docker(dockerOptions), runtime);
  try {
    await client.ping(signal);
  } catch (err) {
    throw wrapError('failed to connect to docker', err);
  }
  return client;
}
