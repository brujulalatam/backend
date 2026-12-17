/** MCP protocol types (Go: internal/mcp/protocol.go). */
export const Version = '0.1.0';

export interface Tool {
  name: string;
  description?: string;
  inputSchema: unknown;
}

export interface ToolResult {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
}

export interface InitializeResult {
  protocolVersion: string;
  capabilities: { tools?: { listChanged?: boolean } };
  serverInfo: { name: string; version?: string };
}

export interface ListToolsResult {
  tools: Tool[];
}

export interface CallToolResult {
  content: ToolResult[];
  isError?: boolean;
}

export function newTextResult(text: string): ToolResult {
  const r: ToolResult = { type: 'text' };
  if (text !== '') r.text = text;
  return r;
}

export function newCallToolResult(text: string): CallToolResult {
  return { content: [newTextResult(text)] };
}

export function newCallToolErrorResult(text: string): CallToolResult {
  return { content: [newTextResult(text)], isError: true };
}

/** The raw JSON result of a tool becomes the text content. */
export function newCallToolResultFromJSON(result: unknown): CallToolResult {
  return { content: [newTextResult(result === undefined ? '' : JSON.stringify(result))] };
}
