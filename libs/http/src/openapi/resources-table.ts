import type { OpenApiDocument } from '@/openapi/document';

const VERBS = ['get', 'post', 'put', 'patch', 'delete'];

/** Every endpoint in Markdown, by resource, for the written guide. A test checks that the guide has this one. */
export function resourcesTable(document: OpenApiDocument): string {
  const sections = document.tags.map((tag) => {
    const rows = Object.entries(document.paths).flatMap(([path, methods]) =>
      VERBS.filter((verb) => methods[verb] && (methods[verb].tags as string[])[0] === tag.name)
        .filter((verb) => !String(methods[verb]!.operationId).endsWith('_unavailable'))
        .map((verb) => `| \`${verb.toUpperCase()} ${path}\` | ${String(methods[verb]!.summary)} |`),
    );
    return [`### ${tag.name}`, '', tag.description, '', '| Address | What it does |', '|---|---|', ...rows].join('\n');
  });
  return sections.join('\n\n');
}
