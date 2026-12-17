import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { wrapError } from '@/common/errors';
import { goSlice } from '@/common/format';
import { DiscoveryService } from '@/discovery/discovery.service';
import { ServiceSource } from '@/discovery/services';

function out(text: string): void {
  process.stdout.write(text);
}

@Command({ name: 'ps' })
export class PsCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'ps',
    short: 'List containers and services',
    long: `List all containers, networks, and services managed by drun
or visible in docker-compose projects.`,
    example: `  drun ps
  drun ps --all
  drun ps --quiet`,
    flags: [boolFlag('all', 'a', 'Show all containers'), boolFlag('quiet', 'q', 'Only show container IDs')],
  };

  constructor(
    app: AppContext,
    private readonly discovery: DiscoveryService,
  ) {
    super(app);
  }

  protected async execute(_args: string[], flags: FlagValues): Promise<void> {
    const client = await this.app.newClient();
    try {
      let result;
      try {
        result = await this.discovery.newServiceDiscovery(client.client).discover();
      } catch (err) {
        throw wrapError('failed to discover services', err);
      }
      const display = this.discovery.newDisplay();
      if (flags.bool('quiet')) {
        display.options = display.options.withQuiet(true);
      }
      out(display.formatDiscoveryResult(result));
    } finally {
      await client.close();
    }
  }
}

@Command({ name: 'services' })
export class ServicesCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'services',
    short: 'Show detailed service discovery',
    long: 'Show detailed information about discovered services and connection suggestions.',
  };

  constructor(
    app: AppContext,
    private readonly discovery: DiscoveryService,
  ) {
    super(app);
  }

  protected async execute(): Promise<void> {
    const client = await this.app.newClient();
    try {
      let result;
      try {
        result = await this.discovery.newServiceDiscovery(client.client).discover();
      } catch (err) {
        throw wrapError('failed to discover services', err);
      }

      if (result.getRunningServices().length === 0) {
        out('No running services found\n');
        return;
      }

      const composeServices = result.getServicesBySource(ServiceSource.Compose);
      const drunServices = result.getServicesBySource(ServiceSource.Drun);
      const manualServices = result.getServicesBySource(ServiceSource.Manual);

      if (composeServices.length > 0) {
        out('Docker Compose services:\n');
        for (const s of composeServices) {
          if (!s.isRunning()) {
            continue;
          }
          out(`  ${s.name} (${s.image})\n`);
          for (const p of s.ports) {
            out(`    Port: ${p.toString()}\n`);
          }
          const connStr = this.discovery.suggestConnectionString(s);
          if (connStr !== '') {
            out(`    Connect: ${connStr}\n`);
          }
        }
        out('\n');
      }

      if (drunServices.length > 0) {
        out('Drun containers:\n');
        for (const s of drunServices) {
          if (s.isRunning()) {
            out(`  ${s.name} (${s.image})\n`);
          }
        }
        out('\n');
      }

      if (manualServices.length > 0) {
        out('Other containers:\n');
        for (const s of manualServices) {
          if (!s.isRunning()) {
            continue;
          }
          out(`  ${s.name} (${s.image})\n`);
          for (const p of s.ports) {
            out(`    Port: ${p.toString()}\n`);
          }
        }
        out('\n');
      }

      out('Networks:\n');
      for (const n of result.networks) {
        if (n.driver === 'null' || n.name === 'none' || n.name === 'host' || n.name === 'bridge') {
          continue;
        }
        out(`  ${n.name} (${n.driver})\n`);
        if (n.containers.length > 0) {
          out(`    Containers: ${goSlice(n.containers)}\n`);
        }
      }
    } finally {
      await client.close();
    }
  }
}
