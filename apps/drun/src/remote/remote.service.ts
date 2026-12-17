import { homedir } from 'node:os';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { RemoteConfig, RemoteManager, RemoteStore, Syncer } from '@/remote/remote';

/** Nest facade of the `remote` package. */
@Injectable()
export class RemoteService {
  /** `~/.drun/remotes`, where the CLI keeps remote configs. */
  defaultStoreDir(): string {
    return join(homedir(), '.drun', 'remotes');
  }

  /** `remote.NewRemoteStore(dir)`; defaults to `~/.drun/remotes`. */
  newRemoteStore(dir: string = this.defaultStoreDir()): RemoteStore {
    return new RemoteStore(dir);
  }

  newRemoteManager(): RemoteManager {
    return new RemoteManager();
  }

  newSyncer(config: RemoteConfig): Syncer {
    return new Syncer(config);
  }

  newRemoteConfig(init: ConstructorParameters<typeof RemoteConfig>[0] = {}): RemoteConfig {
    return new RemoteConfig(init);
  }
}
