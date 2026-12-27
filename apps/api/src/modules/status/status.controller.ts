import { ApiEndpoint, ApiResource, UnavailableActions } from '@brujula/http';
import { getMetrics, getStatus, STATUS } from '@/modules/status/status.docs';
import { StatusService } from '@/modules/status/status.service';

const ONLY_READ = 'It says how the server is right now: there is nothing to change.';

@UnavailableActions({ create: ONLY_READ, update: ONLY_READ, remove: ONLY_READ, item: '/' })
@ApiResource(STATUS)
export class StatusController {
  constructor(private readonly status: StatusService) {}

  @ApiEndpoint(getStatus)
  get() {
    return this.status.status();
  }

  @ApiEndpoint(getMetrics)
  metrics() {
    return this.status.metrics();
  }
}
