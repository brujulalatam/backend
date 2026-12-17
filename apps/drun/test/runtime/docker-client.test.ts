import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ContextCanceledError } from '@/common/errors';
import { BufferWriter } from '@/common/writer';
import {
  DockerApiError,
  demuxStream,
  dockerOptionsForHost,
  isErrNotFound,
  normalizeDockerError,
  splitReference,
} from '@/runtime/docker-client';

/** Not in Go (the SDK did this): checks of the dockerode wrapper the backends rely on. */
describe('docker-client helpers', () => {
  it('maps host URLs to dockerode options', () => {
    expect(dockerOptionsForHost('unix:///var/run/docker.sock')).toMatchObject({ socketPath: '/var/run/docker.sock' });
    expect(dockerOptionsForHost('npipe:////./pipe/docker_engine')).toMatchObject({
      socketPath: '//./pipe/docker_engine',
    });
    expect(dockerOptionsForHost('tcp://10.0.0.1:2375')).toMatchObject({
      host: '10.0.0.1',
      port: '2375',
      protocol: 'http',
    });
    expect(() => dockerOptionsForHost('ftp://x')).toThrow('unable to parse docker host');
  });

  it('normalizes daemon and connection errors like the Go SDK', () => {
    const notFound = normalizeDockerError({ statusCode: 404, json: { message: 'No such container: x' } }, 'unix:///s');
    expect(notFound).toBeInstanceOf(DockerApiError);
    expect(notFound.message).toBe('Error response from daemon: No such container: x');
    expect(isErrNotFound(notFound)).toBe(true);

    const refused = normalizeDockerError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'unix:///s');
    expect(refused.message).toBe('Cannot connect to the Docker daemon at unix:///s. Is the docker daemon running?');

    const controller = new AbortController();
    controller.abort();
    expect(normalizeDockerError(new Error('aborted'), 'h', controller.signal)).toBeInstanceOf(ContextCanceledError);
  });

  it('splits image references', () => {
    expect(splitReference('drun-snapshot/app:v1')).toEqual({ repo: 'drun-snapshot/app', tag: 'v1' });
    expect(splitReference('localhost:5000/app')).toEqual({ repo: 'localhost:5000/app', tag: '' });
  });

  it('demultiplexes stdout and stderr frames, split across chunks', async () => {
    const frame = (stream: number, text: string): Buffer => {
      const payload = Buffer.from(text);
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(payload.length, 4);
      return Buffer.concat([header, payload]);
    };
    const data = Buffer.concat([frame(1, 'hello '), frame(2, 'oops'), frame(1, 'world')]);
    const input = new PassThrough();
    const stdout = new BufferWriter();
    const stderr = new BufferWriter();
    const done = demuxStream(input, stdout, stderr);
    input.write(data.subarray(0, 5));
    input.write(data.subarray(5, 17));
    input.end(data.subarray(17));
    expect(await done).toBe(15);
    expect(stdout.toString()).toBe('hello world');
    expect(stderr.toString()).toBe('oops');
  });
});
