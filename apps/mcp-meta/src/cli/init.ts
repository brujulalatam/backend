import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ensureDir, FlagSet, processOutput, writeFile, type CliOutput, type Command } from '@/cli/commands';

/** Scaffolds a new tool project (Go: cli.InitCommand). */
export class InitCommand implements Command {
  constructor(private readonly io: CliOutput = processOutput) {}

  name(): string {
    return 'init';
  }

  description(): string {
    return 'Create a new tool project';
  }

  usage(): string {
    return `mcp-meta init - Create a new tool project

USAGE:
    mcp-meta init <name> [options]

OPTIONS:
    --language <LANG>    Language: python, go, node (default: python)
    --namespace <NS>     Publisher namespace (default: local)
    --dir <DIR>          Output directory (default: ./<name>)
    -h, --help           Print help

EXAMPLES:
    mcp-meta init my-tool
    mcp-meta init my-tool --language go
    mcp-meta init my-tool --namespace myorg --language python
`;
  }

  run(args: string[]): void {
    if (args.some((a) => a === '-h' || a === '--help' || a === 'help')) {
      this.io.out(this.usage());
      return;
    }

    // The project name is the first positional argument before the flags.
    let name = '';
    let flagArgs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith('-')) {
        flagArgs = args.slice(i);
        break;
      }
      if (name === '') {
        name = arg;
      } else {
        flagArgs = args.slice(i);
        break;
      }
    }
    if (name === '' && args.length > 0 && !args[0].startsWith('-')) {
      name = args[0];
      if (args.length > 1) flagArgs = args.slice(1);
    }

    const fs = new FlagSet('init', this.io);
    fs.string('language', 'python', 'Language: python, go, node');
    fs.string('namespace', 'local', 'Publisher namespace');
    fs.string('dir', '', 'Output directory');
    fs.parse(flagArgs);

    if (name === '' && fs.nArg() > 0) name = fs.arg(0);
    if (name === '') throw new Error('project name is required\n\nUsage: mcp-meta init <name> [options]');
    if (!isValidName(name)) {
      throw new Error(`invalid project name: ${JSON.stringify(name)} (must be lowercase alphanumeric with hyphens)`);
    }

    const language = fs.getString('language');
    if (language !== 'python' && language !== 'go' && language !== 'node') {
      throw new Error(`invalid language: ${JSON.stringify(language)} (must be python, go, or node)`);
    }

    const dir = fs.getString('dir') || name;
    if (existsSync(dir)) throw new Error(`directory already exists: ${dir}`);

    this.io.out(`Creating new ${language} tool project: ${name}\n`);
    try {
      createProject(dir, name, fs.getString('namespace'), language);
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`failed to create project: ${(err as Error).message}`, { cause: err });
    }

    this.io.out('\nProject created successfully!\n\n');
    this.io.out('Next steps:\n');
    this.io.out(`  cd ${dir}\n`);
    this.io.out('  mcp-meta dev        # Start development server\n');
    this.io.out('  mcp-meta test       # Run tests\n');
    this.io.out('  mcp-meta build      # Build container image\n');
    this.io.out('  mcp-meta publish    # Publish to marketplace\n');
  }
}

/** Lowercase letters, digits and hyphens only. */
export function isValidName(name: string): boolean {
  return name !== '' && /^[a-z0-9-]+$/.test(name);
}

export type InitLanguage = 'python' | 'go' | 'node';

export function createProject(dir: string, name: string, namespace: string, language: InitLanguage): void {
  ensureDir(dir);
  ensureDir(path.join(dir, 'tests'));
  writeFile(path.join(dir, 'mcp-meta.yaml'), generateManifest(name, namespace, language));
  const files =
    language === 'python' ? pythonProjectFiles(name) : language === 'go' ? goProjectFiles(name) : nodeProjectFiles(name);
  for (const [file, content] of Object.entries(files)) writeFile(path.join(dir, file), content);
}

const RUNTIMES: Record<InitLanguage, string> = { python: 'python:3.12', go: 'go:1.22', node: 'node:20' };

const COMMANDS: Record<InitLanguage, string> = {
  python: '["uv", "run", "python", "main.py"]',
  go: '["go", "run", "main.go"]',
  node: '["node", "index.js"]',
};

export function generateManifest(name: string, namespace: string, language: InitLanguage): string {
  return `# MCP-Meta Tool Manifest
# See https://mcp-tools.io/docs/manifest for full documentation

apiVersion: mcp-meta/v1
kind: ToolPod

metadata:
  name: ${name}
  namespace: ${namespace}
  version: "0.1.0"
  description: "A new MCP tool"
  license: "MIT"
  keywords:
    - example
  labels:
    category: utilities
    language: ${language}

spec:
  build:
    runtime: ${RUNTIMES[language]}

  command: ${COMMANDS[language]}
  workdir: .

  resources:
    cpu: "0.5"
    memory: "256Mi"
    timeout: 60s

  startupTimeout: 10s
  callTimeout: 30s
  shutdownTimeout: 5s

  healthCheck:
    enabled: true
    interval: 30s

  tools:
    - name: hello
      description: "A simple greeting tool"
      timeout: 10s
      inputSchema:
        type: object
        required:
          - name
        properties:
          name:
            type: string
            description: "Name to greet"
        additionalProperties: false

marketplace:
  pricing:
    model: free
  visibility: public
  categories:
    - utilities
`;
}

function pythonProjectFiles(name: string): Record<string, string> {
  const main = `#!/usr/bin/env python3
"""MCP Tool: ${name}

A JSON-RPC 2.0 server that processes tool calls from mcp-meta.
"""
import sys
import json
from typing import Any


def handle_hello(params: dict) -> dict:
    """Handle the hello tool call."""
    name = params.get("name", "World")
    return {"message": f"Hello, {name}!"}


def handle_ping(params: dict) -> dict:
    """Health check."""
    return {"status": "ok"}


def handle_shutdown(params: dict) -> dict:
    """Graceful shutdown."""
    response = {"status": "shutting_down"}
    print(json.dumps({"jsonrpc": "2.0", "id": None, "result": response}))
    sys.exit(0)


# Tool registry
TOOLS = {
    "hello": handle_hello,
    "ping": handle_ping,
    "shutdown": handle_shutdown,
}


def handle_request(request: dict) -> dict:
    """Process a JSON-RPC request."""
    method = request.get("method")
    params = request.get("params", {})
    request_id = request.get("id")

    if method not in TOOLS:
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"}
        }

    try:
        result = TOOLS[method](params)
        return {"jsonrpc": "2.0", "id": request_id, "result": result}
    except Exception as e:
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32000, "message": str(e)}
        }


def main():
    """Main entry point - reads JSON-RPC requests from stdin."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        try:
            request = json.loads(line)
            response = handle_request(request)
            print(json.dumps(response))
            sys.stdout.flush()
        except json.JSONDecodeError as e:
            error_response = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {e}"}
            }
            print(json.dumps(error_response))
            sys.stdout.flush()


if __name__ == "__main__":
    main()
`;

  const pyproject = `[project]
name = "${name}"
version = "0.1.0"
description = "An MCP tool"
requires-python = ">=3.10"
dependencies = []

[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[tool.uv]
dev-dependencies = [
    "pytest>=8.0.0",
]
`;

  const gitignore = `__pycache__/
*.py[cod]
*$py.class
.venv/
.uv/
dist/
build/
*.egg-info/
.pytest_cache/
`;

  const readme = `# ${name}

An MCP tool built with mcp-meta.

## Development

\`\`\`bash
# Install dependencies
uv sync

# Run development server
mcp-meta dev

# Run tests
mcp-meta test
\`\`\`

## Usage

\`\`\`bash
# Build container
mcp-meta build

# Publish to marketplace
mcp-meta publish
\`\`\`
`;

  const testContent = `"""Tests for the tool."""
import json
from main import handle_request


def test_hello():
    request = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "hello",
        "params": {"name": "Test"}
    }
    response = handle_request(request)
    assert response["result"]["message"] == "Hello, Test!"


def test_ping():
    request = {
        "jsonrpc": "2.0",
        "id": 2,
        "method": "ping",
        "params": {}
    }
    response = handle_request(request)
    assert response["result"]["status"] == "ok"
`;

  return {
    'main.py': main,
    'pyproject.toml': pyproject,
    '.gitignore': gitignore,
    'README.md': readme,
    [path.join('tests', 'test_tool.py')]: testContent,
  };
}

function goProjectFiles(name: string): Record<string, string> {
  const modName = name.replaceAll('-', '');

  const main = `package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
)

type Request struct {
	JSONRPC string          \`json:"jsonrpc"\`
	ID      any             \`json:"id"\`
	Method  string          \`json:"method"\`
	Params  json.RawMessage \`json:"params"\`
}

type Response struct {
	JSONRPC string      \`json:"jsonrpc"\`
	ID      any         \`json:"id"\`
	Result  interface{} \`json:"result,omitempty"\`
	Error   *Error      \`json:"error,omitempty"\`
}

type Error struct {
	Code    int    \`json:"code"\`
	Message string \`json:"message"\`
}

func main() {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 1024*1024), 1024*1024)

	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			continue
		}

		var req Request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			sendError(nil, -32700, "Parse error: "+err.Error())
			continue
		}

		resp := handleRequest(req)
		sendResponse(resp)
	}
}

func handleRequest(req Request) Response {
	switch req.Method {
	case "hello":
		return handleHello(req)
	case "ping":
		return Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]string{"status": "ok"}}
	case "shutdown":
		resp := Response{JSONRPC: "2.0", ID: req.ID, Result: map[string]string{"status": "shutting_down"}}
		sendResponse(resp)
		os.Exit(0)
		return resp
	default:
		return Response{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &Error{Code: -32601, Message: "Method not found: " + req.Method},
		}
	}
}

func handleHello(req Request) Response {
	var params struct {
		Name string \`json:"name"\`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil {
		return Response{JSONRPC: "2.0", ID: req.ID, Error: &Error{Code: -32602, Message: err.Error()}}
	}

	if params.Name == "" {
		params.Name = "World"
	}

	return Response{
		JSONRPC: "2.0",
		ID:      req.ID,
		Result:  map[string]string{"message": fmt.Sprintf("Hello, %s!", params.Name)},
	}
}

func sendResponse(resp Response) {
	data, _ := json.Marshal(resp)
	fmt.Println(string(data))
}

func sendError(id any, code int, message string) {
	resp := Response{JSONRPC: "2.0", ID: id, Error: &Error{Code: code, Message: message}}
	sendResponse(resp)
}
`;

  const gomod = `module ${modName}

go 1.22
`;

  const gitignore = `# Binaries
*.exe
*.exe~
*.dll
*.so
*.dylib

# Test binary
*.test

# Output
/bin/
/dist/

# IDE
.idea/
.vscode/
`;

  const readme = `# ${name}

An MCP tool built with mcp-meta.

## Development

\`\`\`bash
# Run development server
mcp-meta dev

# Run tests
go test ./...
\`\`\`

## Usage

\`\`\`bash
# Build container
mcp-meta build

# Publish to marketplace
mcp-meta publish
\`\`\`
`;

  return { 'main.go': main, 'go.mod': gomod, '.gitignore': gitignore, 'README.md': readme };
}

function nodeProjectFiles(name: string): Record<string, string> {
  const main = `#!/usr/bin/env node
/**
 * MCP Tool: ${name}
 *
 * A JSON-RPC 2.0 server that processes tool calls from mcp-meta.
 */

const readline = require('readline');

const tools = {
  hello: (params) => {
    const name = params.name || 'World';
    return { message: \`Hello, \${name}!\` };
  },

  ping: () => {
    return { status: 'ok' };
  },

  shutdown: () => {
    const response = { status: 'shutting_down' };
    console.log(JSON.stringify({ jsonrpc: '2.0', id: null, result: response }));
    process.exit(0);
  }
};

function handleRequest(request) {
  const { method, params = {}, id } = request;

  if (!tools[method]) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: \`Method not found: \${method}\` }
    };
  }

  try {
    const result = tools[method](params);
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: error.message }
    };
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false
});

rl.on('line', (line) => {
  if (!line.trim()) return;

  try {
    const request = JSON.parse(line);
    const response = handleRequest(request);
    console.log(JSON.stringify(response));
  } catch (error) {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: \`Parse error: \${error.message}\` }
    }));
  }
});
`;

  const packageJSON = `{
  "name": "${name}",
  "version": "0.1.0",
  "description": "An MCP tool",
  "main": "index.js",
  "scripts": {
    "start": "node index.js",
    "test": "node --test tests/"
  },
  "keywords": ["mcp", "tool"],
  "license": "MIT"
}
`;

  const gitignore = `node_modules/
dist/
*.log
.DS_Store
`;

  const readme = `# ${name}

An MCP tool built with mcp-meta.

## Development

\`\`\`bash
# Install dependencies
npm install

# Run development server
mcp-meta dev

# Run tests
npm test
\`\`\`

## Usage

\`\`\`bash
# Build container
mcp-meta build

# Publish to marketplace
mcp-meta publish
\`\`\`
`;

  return { 'index.js': main, 'package.json': packageJSON, '.gitignore': gitignore, 'README.md': readme };
}
