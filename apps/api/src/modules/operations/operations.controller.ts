import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { getOperation, listOperations, OPERATIONS, summarizeOperations } from '@/modules/operations/operations.docs';
import { OperationsService } from '@/modules/operations/operations.service';

@UnavailableActions({
  create: 'The API writes the record on its own, once per call.',
  update: 'A record that could change would not be worth reading.',
  remove: 'A record that could be deleted would not be worth reading. Old operations go away on their own.',
})
@ApiResource(OPERATIONS)
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @ApiEndpoint(listOperations)
  list(@Input() { query }: InputOf<typeof listOperations>) {
    return this.operations.list(query);
  }

  @ApiEndpoint(summarizeOperations)
  summary(@Input() { query }: InputOf<typeof summarizeOperations>) {
    return this.operations.summary(query);
  }

  @ApiEndpoint(getOperation)
  get(@Input() { params }: InputOf<typeof getOperation>) {
    return this.operations.get(params.id);
  }
}
