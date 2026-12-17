import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeExec, runPodLines, type ExecCall } from '@test/helpers';
import { runCommand } from '@/exec';
import { findHttpcli, lookPath } from '@/lookpath';

describe('httpcli pod protocol', () => {
  it('answers ping', async () => {
    const { lines } = await runPodLines(['{"jsonrpc":"2.0","id":1,"method":"ping"}']);
    expect(lines).toEqual(['{"jsonrpc":"2.0","id":1,"result":{"pod":"httpcli","status":"ok"}}']);
  });

  it('echoes any JSON id, including strings and null', async () => {
    const { lines } = await runPodLines(['{"id":"abc","method":"ping"}', '{"method":"ping"}', '{"id":null,"method":"nope"}']);
    expect(lines).toEqual([
      '{"jsonrpc":"2.0","id":"abc","result":{"pod":"httpcli","status":"ok"}}',
      '{"jsonrpc":"2.0","id":null,"result":{"pod":"httpcli","status":"ok"}}',
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32601,"message":"Method not found: nope"}}',
    ]);
  });

  it('answers shutdown and exits without reading further', async () => {
    const { lines, exitCodes } = await runPodLines(['{"id":2,"method":"shutdown"}', '{"id":3,"method":"ping"}']);
    expect(lines).toEqual(['{"jsonrpc":"2.0","id":2,"result":{"status":"shutting_down"}}']);
    expect(exitCodes).toEqual([0]);
  });

  it('answers parse errors with a null id and skips empty lines', async () => {
    const { lines } = await runPodLines('\n{oops\n{"id":4,"method":7}\n[1]\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0])).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
    expect(JSON.parse(lines[0]).error.message).toMatch(/^Parse error: /);
    expect(lines[1]).toBe(
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error: json: cannot unmarshal number into Go struct field Request.method of type string"}}',
    );
    expect(lines[2]).toBe(
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error: json: cannot unmarshal array into Go value of type main.Request"}}',
    );
  });

  it('stops with exit code 1 on a line over the scanner buffer', async () => {
    const { lines, stderr, exitCodes } = await runPodLines([`{"id":1,"method":"ping","x":"${'a'.repeat(1024 * 1024)}"}`]);
    expect(lines).toEqual([]);
    expect(stderr).toBe('Error reading input: bufio.Scanner: token too long\n');
    expect(exitCodes).toEqual([1]);
  });
});

describe('httpcli tools', () => {
  it('builds the http_get command', async () => {
    const calls: ExecCall[] = [];
    const { lines } = await runPodLines(
      ['{"id":1,"method":"http_get","params":{"url":"https://example.com","headers":{"Accept":"text/plain"},"timeout":5}}'],
      { exec: fakeExec(calls, { exitCode: 0, stdout: 'body', stderr: 'warn' }) },
    );
    expect(calls).toEqual([
      { file: '/usr/local/bin/http', args: ['get', 'https://example.com', '-o', 'json', '-H', 'Accept: text/plain', '-t', '5'] },
    ]);
    expect(lines).toEqual(['{"jsonrpc":"2.0","id":1,"result":{"exit_code":0,"response":"body","stderr":"warn"}}']);
  });

  it('builds the http_post command', async () => {
    const calls: ExecCall[] = [];
    await runPodLines(
      ['{"id":1,"method":"http_post","params":{"URL":"https://example.com/api","body":"{\\"a\\":1}","content_type":"application/json","headers":{"X":"y"}}}'],
      { exec: fakeExec(calls) },
    );
    expect(calls[0].args).toEqual([
      'post',
      'https://example.com/api',
      '-o',
      'json',
      '-d',
      '{"a":1}',
      '-c',
      'application/json',
      '-H',
      'X: y',
    ]);
  });

  it('builds the execute_http_file and test_mcp_server commands', async () => {
    const calls: ExecCall[] = [];
    const { lines } = await runPodLines(
      [
        '{"id":1,"method":"execute_http_file","params":{"file_path":"api.http","variables":{"host":"x"},"request_name":"login"}}',
        '{"id":2,"method":"test_mcp_server","params":{"test_file":"t.mcp","transport":"sse","server_url":"http://s","server_command":"node s.js"}}',
      ],
      { exec: fakeExec(calls, { exitCode: 3, stdout: 'out', stderr: '' }) },
    );
    expect(calls[0].args).toEqual(['--file', 'api.http', '-o', 'json', '--var', 'host=x', '--request-name', 'login']);
    expect(calls[1].args).toEqual(['mcp', 't.mcp', '--transport', 'sse', '--server', 'http://s', '--command', 'node s.js']);
    expect(lines[0]).toBe('{"jsonrpc":"2.0","id":1,"result":{"exit_code":3,"response":"out","stderr":""}}');
    expect(lines[1]).toBe('{"jsonrpc":"2.0","id":2,"result":{"exit_code":3,"output":"out","stderr":""}}');
  });

  it('clamps benchmark requests and concurrency and does not check the URL', async () => {
    const calls: ExecCall[] = [];
    await runPodLines(
      [
        '{"id":1,"method":"benchmark","params":{"url":"http://localhost:1","requests":50000,"concurrency":500}}',
        '{"id":2,"method":"benchmark","params":{"url":"https://e.com","requests":-1}}',
        '{"id":3,"method":"benchmark","params":{"url":"https://e.com","requests":7,"concurrency":3}}',
      ],
      { exec: fakeExec(calls) },
    );
    expect(calls.map((call) => call.args)).toEqual([
      ['benchmark', '-n', '10000', '-c', '100', 'http://localhost:1'],
      ['benchmark', '-n', '100', '-c', '10', 'https://e.com'],
      ['benchmark', '-n', '7', '-c', '3', 'https://e.com'],
    ]);
  });

  it('validates params in the original order', async () => {
    const calls: ExecCall[] = [];
    const { lines } = await runPodLines(
      [
        '{"id":1,"method":"http_get","params":{}}',
        '{"id":2,"method":"http_get","params":{"url":"http://127.0.0.1:9876/v1/tools"}}',
        '{"id":3,"method":"http_get","params":{"url":"http://127.0.0.1:9876/v1/tools","allow_internal":true}}',
        '{"id":4,"method":"execute_http_file","params":{"file_path":"../etc/passwd"}}',
        '{"id":5,"method":"test_mcp_server","params":{}}',
        '{"id":6,"method":"http_post","params":"x"}',
        '{"id":7,"method":"http_get","params":{"url":"https://e.com","timeout":1.5}}',
        '{"id":8,"method":"http_get","params":{"url":"https://e.com","headers":{"a":1}}}',
        '{"id":9,"method":"benchmark","params":{"url":1}}',
        '{"id":10,"method":"http_get","params":null}',
      ],
      { exec: fakeExec(calls) },
    );
    expect(lines.map((line) => JSON.parse(line).error?.message ?? 'ok')).toEqual([
      'Missing required parameter: url',
      'URL blocked: internal/private addresses not allowed',
      'ok',
      'Path traversal not allowed',
      'Missing required parameter: test_file',
      'Invalid params: json: cannot unmarshal string into Go value of type main.HttpPostParams',
      'Invalid params: json: cannot unmarshal number 1.5 into Go struct field HttpGetParams.timeout of type int',
      'Invalid params: json: cannot unmarshal number into Go struct field HttpGetParams.headers of type string',
      'Invalid params: json: cannot unmarshal number into Go struct field BenchmarkParams.url of type string',
      'Missing required parameter: url',
    ]);
    expect(lines.slice(0, 2).map((line) => JSON.parse(line).error.code)).toEqual([-32602, -32602]);
    expect(calls).toHaveLength(1);
  });

  it('fails with -32000 when the binary is missing or cannot start', async () => {
    const missing = await runPodLines(['{"id":1,"method":"http_get","params":{"url":"https://e.com"}}'], {
      env: { PATH: '' },
    });
    expect(missing.lines).toEqual(['{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"httpcli not found in PATH"}}']);

    const broken = await runPodLines(['{"id":2,"method":"benchmark","params":{"url":"https://e.com"}}'], {
      env: { HTTPCLI_BIN: path.join(tmpdir(), 'definitely-missing-httpcli-binary') },
      exec: runCommand,
    });
    const error = JSON.parse(broken.lines[0]).error;
    expect(error.code).toBe(-32000);
    expect(error.message).toContain('ENOENT');
  });

  it('runs the real binary and reports its exit code and output', async () => {
    // node treats "get" as a script path and exits non-zero with an error on stderr.
    const { lines } = await runPodLines(['{"id":1,"method":"http_get","params":{"url":"https://example.com"}}'], {
      env: { HTTPCLI_BIN: process.execPath },
      exec: runCommand,
    });
    const result = JSON.parse(lines[0]).result;
    expect(result.exit_code).not.toBe(0);
    expect(result.response).toBe('');
    expect(result.stderr).toContain('get');
  });
});

describe('httpcli binary lookup', () => {
  it('prefers HTTPCLI_BIN', () => {
    expect(findHttpcli({ HTTPCLI_BIN: '/opt/httpcli', PATH: '' })).toBe('/opt/httpcli');
  });

  it('finds http before httpcli on PATH and ignores relative PATH entries', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'httpcli-path-'));
    try {
      const windows = process.platform === 'win32';
      const name = (base: string) => (windows ? `${base}.cmd` : base);
      writeFileSync(path.join(dir, name('httpcli')), '');
      if (!windows) chmodSync(path.join(dir, name('httpcli')), 0o755);
      expect(findHttpcli({ PATH: dir })).toBe(path.join(dir, name('httpcli')));
      writeFileSync(path.join(dir, name('http')), '');
      if (!windows) chmodSync(path.join(dir, name('http')), 0o755);
      expect(findHttpcli({ PATH: dir })).toBe(path.join(dir, name('http')));
      expect(lookPath('missing-binary', { PATH: dir })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips non-executable files on POSIX', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'httpcli-noexec-'));
    try {
      writeFileSync(path.join(dir, 'http'), '');
      chmodSync(path.join(dir, 'http'), 0o644);
      if (process.platform !== 'win32') expect(lookPath('http', { PATH: dir }, 'linux')).toBeNull();
      expect(lookPath('http', { PATH: 'relative-dir' }, 'linux')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
