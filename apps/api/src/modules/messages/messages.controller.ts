import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { Paid, type PaidCall } from '@/access/paid.guard';
import { MESSAGES, sendMessage } from '@/modules/messages/messages.docs';
import { MessagesService } from '@/modules/messages/messages.service';

const NOT_STORED = 'Messages are not stored: keep the answer, and go on with its context_id.';

@UnavailableActions({ list: NOT_STORED, get: NOT_STORED, update: NOT_STORED, remove: NOT_STORED })
@ApiResource(MESSAGES)
export class MessagesController {
  constructor(private readonly messages: MessagesService) {}

  @ApiEndpoint(sendMessage)
  send(@Paid() paid: PaidCall, @Input() { body }: InputOf<typeof sendMessage>) {
    return this.messages.send(paid, body);
  }
}
