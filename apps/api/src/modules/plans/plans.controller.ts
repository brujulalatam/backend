import { CurrentPerson, type Person } from '@brujula/code-review';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { createPlan, PLANS, revisePlan } from '@/modules/plans/plans.docs';
import { PlansService } from '@/modules/plans/plans.service';

const NOT_STORED = 'Plans are not stored: keep the one you got.';

@UnavailableActions({
  list: NOT_STORED,
  get: NOT_STORED,
  update: 'Ask for a new version with POST /api/v2/plans/revisions.',
  remove: NOT_STORED,
})
@ApiResource(PLANS)
export class PlansController {
  constructor(private readonly plans: PlansService) {}

  @ApiEndpoint(createPlan)
  create(@CurrentPerson() person: Person, @Input() { body }: InputOf<typeof createPlan>) {
    return this.plans.create(person, body);
  }

  @ApiEndpoint(revisePlan)
  revise(@CurrentPerson() person: Person, @Input() { body }: InputOf<typeof revisePlan>) {
    return this.plans.revise(person, body);
  }
}
