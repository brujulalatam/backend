import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Controller, Delete, Get, Param, Post, Req, Res } from '@nestjs/common';
import busboy from 'busboy';
import { ApiCore } from '@/api/api-core';
import { requestContext } from '@/api/http';
import { writeError, writeJson } from '@/common/go-json';
import { DeployStatus } from '@/deploy/deploy';
import { goQuote } from '@/registry/manifest';

interface UploadedFile {
  field: string;
  filename: string;
  data: Buffer;
}

/** Reads every file part of a multipart/form-data body with Go's ParseMultipartForm error texts. */
export function parseMultipartFiles(req: IncomingMessage): Promise<UploadedFile[]> {
  const contentType = req.headers['content-type'] ?? '';
  const [mediaType, ...paramParts] = contentType.split(';').map((s) => s.trim());
  if (mediaType.toLowerCase() !== 'multipart/form-data') {
    return Promise.reject(new Error("request Content-Type isn't multipart/form-data"));
  }
  if (!paramParts.some((p) => /^boundary=/i.test(p) && p.length > 'boundary='.length)) {
    return Promise.reject(new Error('no multipart boundary param in Content-Type'));
  }
  return new Promise((resolve, reject) => {
    const files: UploadedFile[] = [];
    let bb: busboy.Busboy;
    try {
      bb = busboy({ headers: req.headers });
    } catch (err) {
      reject(err);
      return;
    }
    bb.on('file', (field, stream, info) => {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        if (info.filename) files.push({ field, filename: info.filename, data: Buffer.concat(chunks) });
      });
    });
    bb.on('error', (err) => reject(err));
    bb.on('close', () => resolve(files));
    req.pipe(bb);
  });
}

/** Go's validateNoPathTraversal: walks the tree without following links and rejects anything outside it. */
export function validateNoPathTraversal(dir: string): void {
  const absDir = path.resolve(dir);
  const walk = (p: string): void => {
    const rel = path.relative(absDir, p);
    if (rel.startsWith('..')) throw new Error(`path ${goQuote(p)} escapes extraction directory`);
    if (lstatSync(p).isDirectory()) for (const entry of readdirSync(p)) walk(path.join(p, entry));
  };
  walk(absDir);
}

function runTar(archive: string, dest: string): Promise<{ error?: string; output: string }> {
  return new Promise((resolve) => {
    execFile('tar', ['xzf', archive, '-C', dest], { windowsHide: true }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`;
      if (!err) return resolve({ output });
      const e = err as NodeJS.ErrnoException & { code?: number | string };
      if (e.code === 'ENOENT') return resolve({ error: 'exec: "tar": executable file not found in $PATH', output });
      resolve({ error: typeof e.code === 'number' ? `exit status ${e.code}` : e.message, output });
    });
  });
}

@Controller()
export class MarketplaceController {
  constructor(private readonly core: ApiCore) {}

  @Post('/v1/marketplace/deploy')
  async deploy(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const deployer = this.core.deployer;
    if (!deployer) {
      writeError(res, 503, 'marketplace not configured');
      return;
    }
    let files: UploadedFile[];
    try {
      files = await parseMultipartFiles(req);
    } catch (err) {
      writeError(res, 400, 'invalid multipart form: ' + (err as Error).message);
      return;
    }
    const manifestFile = files.find((f) => f.field === 'manifest');
    if (!manifestFile) {
      writeError(res, 400, 'manifest file required');
      return;
    }
    const manifestData = manifestFile.data;
    let tmpDir: string;
    try {
      tmpDir = mkdtempSync(path.join(tmpdir(), 'mcp-meta-deploy-'));
    } catch (err) {
      writeError(res, 500, 'create temp dir: ' + (err as Error).message);
      return;
    }
    try {
      writeFileSync(path.join(tmpDir, 'manifest.yaml'), manifestData, { mode: 0o644 });
      for (const file of files) {
        if (file.field === 'manifest' || file.filename === '') continue;
        const fileName = path.basename(file.filename);
        if (fileName === '.' || fileName === '..' || fileName === '') continue;
        if (fileName.endsWith('.tar.gz') || fileName.endsWith('.tgz')) {
          const codePath = path.join(tmpDir, 'code.tar.gz');
          writeFileSync(codePath, file.data, { mode: 0o644 });
          const { error, output } = await runTar(codePath, tmpDir);
          if (error) {
            writeError(res, 400, `extract code: ${error}\n${output}`);
            return;
          }
          try {
            validateNoPathTraversal(tmpDir);
          } catch (err) {
            writeError(res, 400, `unsafe archive: ${(err as Error).message}`);
            return;
          }
        } else {
          writeFileSync(path.join(tmpDir, fileName), file.data, { mode: 0o644 });
        }
      }
      const result = await deployer.deploy(requestContext(req), { sourceDir: tmpDir, manifestData });
      writeJson(res, result.status === DeployStatus.Failed ? 422 : 200, result);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  @Get('/v1/marketplace/agents')
  list(@Req() _req: IncomingMessage, @Res() res: ServerResponse): void {
    if (!this.core.deployer) {
      writeError(res, 503, 'marketplace not configured');
      return;
    }
    writeJson(res, 200, { agents: this.core.registry.allAgentPods().length, tools: this.core.registry.allTools().length });
  }

  @Get('/v1/marketplace/agents/:name')
  get(@Param('name') name: string, @Res() res: ServerResponse): void {
    if (!this.core.deployer) {
      writeError(res, 503, 'marketplace not configured');
      return;
    }
    const spec = this.core.registry.getPodSpec(name);
    if (!spec) {
      writeError(res, 404, `agent ${goQuote(name)} not found`);
      return;
    }
    writeJson(res, 200, { language: spec.language ?? '', name: spec.name, skills: spec.skills?.length ?? 0, tools: spec.tools.length });
  }

  @Delete('/v1/marketplace/agents/:name')
  async undeploy(@Param('name') name: string, @Res() res: ServerResponse): Promise<void> {
    const deployer = this.core.deployer;
    if (!deployer) {
      writeError(res, 503, 'marketplace not configured');
      return;
    }
    try {
      await deployer.undeploy(name);
    } catch (err) {
      writeError(res, 500, (err as Error).message);
      return;
    }
    writeJson(res, 200, { agent: name, status: 'undeployed' });
  }
}
