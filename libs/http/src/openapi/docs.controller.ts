import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Controller, Get, Header, Param, StreamableFile } from '@nestjs/common';
import { ApiError } from '@/answers/api-error';
import type { OpenApiDocument } from '@/openapi/document';
import { ApiDocument } from '@/openapi/api-document';

const ASSETS: Record<string, string> = { 'swagger-ui.css': 'text/css', 'swagger-ui-bundle.js': 'text/javascript' };
const requireFrom = createRequire(import.meta.url);

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Brújula API</title>
    <link rel="stylesheet" href="/api/docs/assets/swagger-ui.css" />
  </head>
  <body>
    <div id="docs"></div>
    <script src="/api/docs/assets/swagger-ui-bundle.js"></script>
    <script>
      SwaggerUIBundle({ url: '/api/docs/openapi.json', dom_id: '#docs', deepLinking: true, docExpansion: 'none', filter: true });
    </script>
  </body>
</html>
`;

/** Swagger UI at `/api/docs` and the contract it reads. */
@Controller('api/docs')
export class DocsController {
  constructor(private readonly contract: ApiDocument) {}

  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  page(): string {
    return PAGE;
  }

  @Get('openapi.json')
  document(): OpenApiDocument {
    return this.contract.document;
  }

  @Get('assets/:file')
  async asset(@Param('file') file: string): Promise<StreamableFile> {
    const type = Object.hasOwn(ASSETS, file) ? ASSETS[file] : undefined;
    if (!type) throw new ApiError('route_not_found');
    return new StreamableFile(await readFile(requireFrom.resolve(`swagger-ui-dist/${file}`)), { type });
  }
}
