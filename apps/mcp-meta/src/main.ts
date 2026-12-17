import 'reflect-metadata';
import { createCli } from '@/cli/cli';
import { runServer } from '@/server';

/** Go: main.run — CLI help, then subcommands, then the server. */
export async function run(argv: string[]): Promise<void> {
  const cli = createCli();
  if (argv.length > 0 && (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h')) {
    // Go returns without output when asked about a specific subcommand.
    if (argv.length > 1 && cli.isSubcommand(argv[1])) return;
    cli.printHelp();
    return;
  }
  if (await cli.run(argv)) return;
  await runServer(argv);
}

/** Exits like Go's main once stdout and stderr have drained (pipes are asynchronous in Node). */
function exit(code: number): void {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

run(process.argv.slice(2)).then(
  () => exit(0),
  (err: unknown) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    exit(1);
  },
);
