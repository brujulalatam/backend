import { Injectable } from '@nestjs/common';
import { goJson } from '@/common/format';
import type { Config, ServiceConfig } from '@/config/config';

/** Status of an LSP/DAP service as printed by `drun lsp` (Go `cli.LSPServiceInfo`). */
export interface LspServiceInfo {
  server: string;
  host: string;
  port: number;
  status: string;
  /** Omitted from JSON when empty (`json:"command,omitempty"`). */
  command?: string;
}

const LOCALHOST = '127.0.0.1';

/** LSP/DAP service descriptions for `drun lsp` (extracted from Go `cli/lsp.go`). */
@Injectable()
export class LspService {
  /** Info for a configured service with the given status. */
  serviceInfo(server: string, config: ServiceConfig, status: string): LspServiceInfo {
    return { server, host: LOCALHOST, port: config.port ?? 0, status, command: config.command ?? '' };
  }

  /** The LSP and DAP services configured under `dev:`. */
  configuredServices(cfg: Config): LspServiceInfo[] {
    const services: LspServiceInfo[] = [];
    if (cfg.dev?.lsp) {
      services.push(this.serviceInfo(cfg.dev.lsp.name ?? '', cfg.dev.lsp, 'configured'));
    }
    if (cfg.dev?.dap) {
      services.push(this.serviceInfo(cfg.dev.dap.name ?? '', cfg.dev.dap, 'configured'));
    }
    return services;
  }

  /** The shell command that stops a server inside the container. */
  stopCommand(server: string): string {
    return `pkill -f '${server}' || true`;
  }

  stoppedInfo(server: string): LspServiceInfo {
    return { server, host: '', port: 0, status: 'stopped' };
  }

  /** `json.MarshalIndent` of one info or a list, with Go's field order and `omitempty`. */
  static toJson(value: unknown): string {
    const normalize = (info: LspServiceInfo): Record<string, unknown> => {
      const ordered: Record<string, unknown> = {
        server: info.server,
        host: info.host,
        port: info.port,
        status: info.status,
      };
      if (info.command) {
        ordered.command = info.command;
      }
      return ordered;
    };
    if (Array.isArray(value)) {
      return goJson(value.map((item) => normalize(item as LspServiceInfo)));
    }
    return goJson(normalize(value as LspServiceInfo));
  }
}
