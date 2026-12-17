import type { ComposeFile } from '@/discovery/compose';
import {
  type DiscoveryResult,
  type NetworkInfo,
  type PortMapping,
  type ServiceInfo,
  type ServiceSource,
  suggestConnectionString,
} from '@/discovery/services';

export class DisplayOptions {
  quiet = false;
  wide = false;

  withQuiet(quiet: boolean): this {
    this.quiet = quiet;
    return this;
  }

  withWide(wide: boolean): this {
    this.wide = wide;
    return this;
  }
}

/** Go's `len` of a string: its UTF-8 byte length (used for column widths). */
function byteLength(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function padRight(s: string, width: number): string {
  const length = byteLength(s);
  if (length >= width) {
    return s;
  }
  return s + ' '.repeat(width - length);
}

/** Left-aligned text table with two spaces between columns. */
export class TableBuilder {
  private headers: string[] = [];
  private rows: string[][] = [];
  private widths: number[] = [];

  addHeader(...headers: string[]): void {
    this.headers = headers;
    this.widths = headers.map(byteLength);
  }

  addRow(...cells: string[]): void {
    const row = this.headers.map((_, i) => cells[i] ?? '');
    row.forEach((cell, i) => {
      if (byteLength(cell) > (this.widths[i] ?? 0)) {
        this.widths[i] = byteLength(cell);
      }
    });
    this.rows.push(row);
  }

  toString(): string {
    if (this.headers.length === 0) {
      return '';
    }
    const line = (cells: readonly string[]): string =>
      `${cells.map((cell, i) => padRight(cell, this.widths[i] ?? 0)).join('  ')}\n`;
    return line(this.headers) + this.rows.map(line).join('');
  }
}

/** Formats discovery results for the terminal. */
export class Display {
  options = new DisplayOptions();

  formatContainers(services: readonly ServiceInfo[]): string {
    if (services.length === 0) {
      return 'No containers found\n';
    }
    if (this.options.quiet) {
      return services.map((s) => `${s.containerId}\n`).join('');
    }
    const tb = new TableBuilder();
    tb.addHeader('NAME', 'IMAGE', 'STATUS', 'PORTS');
    for (const s of services) {
      tb.addRow(s.name, s.image, s.status, this.formatPortMappings(s.ports));
    }
    return tb.toString();
  }

  formatNetworks(networks: readonly NetworkInfo[]): string {
    if (networks.length === 0) {
      return 'No networks found\n';
    }
    const tb = new TableBuilder();
    tb.addHeader('NAME', 'DRIVER', 'SCOPE', 'CONTAINERS');
    for (const n of networks) {
      tb.addRow(n.name, n.driver, n.scope, this.formatNetworkContainers(n.containers));
    }
    return tb.toString();
  }

  formatServices(services: readonly ServiceInfo[]): string {
    if (services.length === 0) {
      return 'No services found\n';
    }
    const tb = new TableBuilder();
    tb.addHeader('NAME', 'IMAGE', 'STATUS', 'CONNECTION');
    for (const s of services) {
      const connection = suggestConnectionString(s);
      tb.addRow(s.name, s.image, s.status, connection === '' ? '-' : connection);
    }
    return tb.toString();
  }

  formatDiscoveryResult(result: DiscoveryResult): string {
    return (
      '=== Containers ===\n' +
      this.formatContainers(result.services) +
      '\n=== Networks ===\n' +
      this.formatNetworks(result.networks)
    );
  }

  formatPortMappings(ports: readonly PortMapping[]): string {
    if (ports.length === 0) {
      return '-';
    }
    return ports.map((p) => p.toString()).join(', ');
  }

  formatStatus(status: string): string {
    return status;
  }

  formatSource(source: ServiceSource): string {
    return source;
  }

  /** Comma-separated names, at most five followed by `(+N more)`. */
  formatNetworkContainers(containers: readonly string[]): string {
    if (containers.length === 0) {
      return '-';
    }
    const maxDisplay = 5;
    if (containers.length > maxDisplay) {
      return `${containers.slice(0, maxDisplay).join(', ')} (+${containers.length - maxDisplay} more)`;
    }
    return containers.join(', ');
  }

  formatComposeFile(cf: ComposeFile): string {
    let out = `Compose File: ${cf.path}\n`;
    out += `Version: ${cf.version}\n`;
    out += '\nServices:\n';
    for (const [name, svc] of Object.entries(cf.services)) {
      out += `  - ${name} (${svc.image})\n`;
    }
    const networks = Object.keys(cf.networks);
    if (networks.length > 0) {
      out += '\nNetworks:\n';
      for (const name of networks) {
        out += `  - ${name}\n`;
      }
    }
    const volumes = Object.keys(cf.volumes);
    if (volumes.length > 0) {
      out += '\nVolumes:\n';
      for (const name of volumes) {
        out += `  - ${name}\n`;
      }
    }
    return out;
  }

  formatServiceDetails(s: ServiceInfo): string {
    let out = `Name: ${s.name}\n`;
    out += `Container ID: ${s.containerId}\n`;
    out += `Image: ${s.image}\n`;
    out += `Status: ${s.status}\n`;
    out += `Source: ${s.source()}\n`;
    if (s.networks.length > 0) {
      out += `Networks: ${s.networks.join(', ')}\n`;
    }
    if (s.ports.length > 0) {
      out += `Ports: ${this.formatPortMappings(s.ports)}\n`;
    }
    const connection = suggestConnectionString(s);
    if (connection !== '') {
      out += `Connection: ${connection}\n`;
    }
    return out;
  }

  formatNetworkDetails(n: NetworkInfo): string {
    let out = `Name: ${n.name}\n`;
    out += `ID: ${n.id}\n`;
    out += `Driver: ${n.driver}\n`;
    out += `Scope: ${n.scope}\n`;
    if (n.internal) {
      out += 'Internal: yes\n';
    }
    if (n.containers.length > 0) {
      out += `Containers: ${n.containers.join(', ')}\n`;
    }
    return out;
  }
}
