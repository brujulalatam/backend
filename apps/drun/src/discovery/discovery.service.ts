import { Injectable } from '@nestjs/common';
import { ComposeDiscovery } from '@/discovery/compose';
import { Display, DisplayOptions, TableBuilder } from '@/discovery/display';
import {
  type DiscoveryDockerClient,
  DiscoveryResult,
  ServiceDiscovery,
  type ServiceInfo,
  suggestConnectionString,
  suggestConnectionStringByNetwork,
} from '@/discovery/services';

/** Nest facade of the `discovery` package. */
@Injectable()
export class DiscoveryService {
  newServiceDiscovery(client: DiscoveryDockerClient | null): ServiceDiscovery {
    return new ServiceDiscovery(client);
  }

  newComposeDiscovery(): ComposeDiscovery {
    return new ComposeDiscovery();
  }

  newDisplay(): Display {
    return new Display();
  }

  newDisplayOptions(): DisplayOptions {
    return new DisplayOptions();
  }

  newTableBuilder(): TableBuilder {
    return new TableBuilder();
  }

  newDiscoveryResult(): DiscoveryResult {
    return new DiscoveryResult();
  }

  suggestConnectionString(info: ServiceInfo): string {
    return suggestConnectionString(info);
  }

  suggestConnectionStringByNetwork(info: ServiceInfo, network: string): string {
    return suggestConnectionStringByNetwork(info, network);
  }
}
