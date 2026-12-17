import { Module } from '@nestjs/common';
import { BuildService } from '@/build/build.service';
import { AppContext } from '@/cli/app-context';
import { BuildCommand } from '@/cli/commands/build.command';
import { CleanupCommand, CleanupPruneCommand, PruneCommand } from '@/cli/commands/cleanup.command';
import { DiffCommand, StatusCommand, StopCommand } from '@/cli/commands/container.commands';
import { DebugCommand } from '@/cli/commands/debug.command';
import { PsCommand, ServicesCommand } from '@/cli/commands/discovery.commands';
import { EnvCommand, EnvListCommand, EnvPruneCommand } from '@/cli/commands/env.command';
import { HelpCommand } from '@/cli/commands/help.command';
import { InitCommand } from '@/cli/commands/init.command';
import { LspCommand, LspStartCommand, LspStatusCommand, LspStopCommand } from '@/cli/commands/lsp.command';
import { PathmapCommand } from '@/cli/commands/pathmap.command';
import {
  RemoteAddCommand,
  RemoteCommand,
  RemoteListCommand,
  RemoteRemoveCommand,
  RemoteRunCommand,
  RemoteSyncCommand,
  RemoteTestCommand,
} from '@/cli/commands/remote.command';
import { DrunRootCommand } from '@/cli/commands/root.command';
import { RunCommand } from '@/cli/commands/run.command';
import { ScriptsCommand } from '@/cli/commands/scripts.command';
import {
  SnapshotCommand,
  SnapshotCreateCommand,
  SnapshotDeleteCommand,
  SnapshotExportCommand,
  SnapshotImportCommand,
  SnapshotListCommand,
  SnapshotRestoreCommand,
} from '@/cli/commands/snapshot.command';
import { ContainerService } from '@/container/container.service';
import { DebugService } from '@/debug/debug.service';
import { DiffService } from '@/diff/diff.service';
import { DiscoveryService } from '@/discovery/discovery.service';
import { LockService } from '@/lock/lock.service';
import { LspService } from '@/lsp/lsp.service';
import { PathmapService } from '@/pathmap/pathmap.service';
import { RemoteService } from '@/remote/remote.service';
import { RuntimeService } from '@/runtime/runtime.service';
import { SnapshotService } from '@/snapshot/snapshot.service';

/** One NestJS service per Go package. */
const SERVICES = [
  BuildService,
  ContainerService,
  DebugService,
  DiffService,
  DiscoveryService,
  LockService,
  LspService,
  PathmapService,
  RemoteService,
  RuntimeService,
  SnapshotService,
];

/** Every cobra command of the Go CLI as a nest-commander provider. */
const COMMANDS = [
  DrunRootCommand,
  HelpCommand,
  RunCommand,
  BuildCommand,
  PsCommand,
  ScriptsCommand,
  SnapshotCommand,
  SnapshotCreateCommand,
  SnapshotListCommand,
  SnapshotRestoreCommand,
  SnapshotDeleteCommand,
  SnapshotExportCommand,
  SnapshotImportCommand,
  DebugCommand,
  CleanupCommand,
  CleanupPruneCommand,
  InitCommand,
  ServicesCommand,
  EnvCommand,
  EnvListCommand,
  EnvPruneCommand,
  DiffCommand,
  StopCommand,
  StatusCommand,
  PruneCommand,
  RemoteCommand,
  RemoteAddCommand,
  RemoteListCommand,
  RemoteRemoveCommand,
  RemoteTestCommand,
  RemoteSyncCommand,
  RemoteRunCommand,
  LspCommand,
  LspStartCommand,
  LspStatusCommand,
  LspStopCommand,
  PathmapCommand,
];

/** drun: the container runner CLI (port of the Go tool), built on nest-commander. */
@Module({
  providers: [
    ...SERVICES,
    {
      provide: AppContext,
      useFactory: (runtime: RuntimeService) => new AppContext(runtime),
      inject: [RuntimeService],
    },
    ...COMMANDS,
  ],
})
export class AppModule {}
