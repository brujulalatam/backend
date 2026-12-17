import { Injectable } from '@nestjs/common';
import {
  ExportOptions,
  ImportOptions,
  parseSnapshotMetadata,
  type SnapshotDockerClient,
  SnapshotInfo,
  SnapshotList,
  SnapshotManager,
  SnapshotOptions,
  SnapshotStore,
  validateSnapshotName,
} from '@/snapshot/snapshot';

/** Nest facade of the `snapshot` package. */
@Injectable()
export class SnapshotService {
  newSnapshotManager(client: SnapshotDockerClient | null): SnapshotManager {
    return new SnapshotManager(client);
  }

  newSnapshotStore(dir: string): SnapshotStore {
    return new SnapshotStore(dir);
  }

  newSnapshotOptions(): SnapshotOptions {
    return new SnapshotOptions();
  }

  newSnapshotList(): SnapshotList {
    return new SnapshotList();
  }

  newExportOptions(): ExportOptions {
    return new ExportOptions();
  }

  newImportOptions(): ImportOptions {
    return new ImportOptions();
  }

  validateSnapshotName(name: string): void {
    validateSnapshotName(name);
  }

  parseSnapshotMetadata(labels: Readonly<Record<string, string>> | null | undefined): SnapshotInfo {
    return parseSnapshotMetadata(labels);
  }
}
