import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { getVerification, VERIFICATIONS, verifyDeliverable } from '@/modules/verifications/verifications.docs';
import { VerificationsService } from '@/modules/verifications/verifications.service';

@UnavailableActions({
  list: 'Verdicts are read one by one, with the id of the task.',
  update: 'A verdict is on Stellar and cannot change.',
  remove: 'A verdict is on Stellar and cannot be deleted.',
  item: '/:task_id',
})
@ApiResource(VERIFICATIONS)
export class VerificationsController {
  constructor(private readonly verifications: VerificationsService) {}

  @ApiEndpoint(getVerification)
  get(@Input() { params }: InputOf<typeof getVerification>) {
    return this.verifications.get(params.task_id);
  }

  @ApiEndpoint(verifyDeliverable)
  verify(@Input() { body }: InputOf<typeof verifyDeliverable>) {
    return this.verifications.verify(body);
  }
}
