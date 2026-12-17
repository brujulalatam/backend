import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { exactArgs } from '@/cli/framework/args';
import { DrunCommand } from '@/cli/framework/drun-command';
import { boolFlag, type FlagValues } from '@/cli/framework/flags';
import type { CommandSpec } from '@/cli/framework/types';
import { goJson } from '@/common/format';
import type { Mount } from '@/pathmap/pathmap';
import { PathmapService } from '@/pathmap/pathmap.service';

@Command({ name: 'pathmap' })
export class PathmapCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'pathmap <path>',
    short: 'Translate paths between container and host',
    long: `Translate file paths between the container and host filesystem.

By default, converts a container path to a host path.
Use --reverse to convert a host path to a container path.`,
    example: `  drun pathmap /workspace/main.go       # Container to host
  drun pathmap --reverse ~/project/main.go  # Host to container
  drun pathmap --json /workspace/main.go    # JSON output`,
    args: exactArgs(1),
    flags: [
      boolFlag('reverse', 'r', 'Convert host path to container path'),
      boolFlag('json', undefined, 'Output as JSON'),
    ],
  };

  constructor(
    app: AppContext,
    private readonly pathmap: PathmapService,
  ) {
    super(app);
  }

  protected execute(args: string[], flags: FlagValues): Promise<void> {
    const cfg = this.app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found in current directory');
    }
    const path = args[0] as string;

    const mounts: Mount[] = cfg.mounts.map((m) => ({ source: m.source, target: m.target }));
    if (mounts.length === 0) {
      throw new Error('no mounts configured');
    }

    const mapper = this.pathmap.newMapper(mounts, this.pathmap.withWorkdir(cfg.workdir));
    const reverse = flags.bool('reverse');
    let result: { container: string; host: string };
    try {
      result = reverse
        ? { container: mapper.toContainer(path), host: path }
        : { container: path, host: mapper.toHost(path) };
    } catch {
      throw new Error(`path not in any mount: ${path}`);
    }

    if (flags.bool('json')) {
      process.stdout.write(`${goJson({ container: result.container, host: result.host })}\n`);
    } else {
      process.stdout.write(`${reverse ? result.container : result.host}\n`);
    }
    return Promise.resolve();
  }
}
