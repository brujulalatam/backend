import { CurrentPerson, type Person } from '@brujula/code-review';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { decideDispute, DISPUTES, getDispute, listDisputes } from '@/modules/disputes/disputes.docs';
import { DisputesService } from '@/modules/disputes/disputes.service';

@UnavailableActions({
  create: 'The client of a payment opens it, with the `dispute` step at POST /api/v2/payments/:id/transactions.',
  update: 'A decision is on Stellar and does not change. Decide it with POST /api/v2/disputes/:id/decision.',
  remove: 'Disputes are kept, so what was decided can always be read.',
})
@ApiResource(DISPUTES)
export class DisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @ApiEndpoint(listDisputes)
  list(@Input() { query }: InputOf<typeof listDisputes>) {
    return this.disputes.list(query);
  }

  @ApiEndpoint(getDispute)
  get(@Input() { params }: InputOf<typeof getDispute>) {
    return this.disputes.get(params.id);
  }

  @ApiEndpoint(decideDispute)
  decide(@CurrentPerson() person: Person, @Input() { params, body }: InputOf<typeof decideDispute>) {
    return this.disputes.decide(person, params.id, body);
  }
}
