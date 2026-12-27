import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { Paid, type PaidCall } from '@/access/paid.guard';
import { createDebate, DEBATES } from '@/modules/debates/debates.docs';
import { DebatesService } from '@/modules/debates/debates.service';

const NOT_STORED = 'Debates are not stored: keep the answer.';

@UnavailableActions({ list: NOT_STORED, get: NOT_STORED, update: NOT_STORED, remove: NOT_STORED })
@ApiResource(DEBATES)
export class DebatesController {
  constructor(private readonly debates: DebatesService) {}

  @ApiEndpoint(createDebate)
  create(@Paid() paid: PaidCall, @Input() { body }: InputOf<typeof createDebate>) {
    return this.debates.create(paid, body.question);
  }
}
