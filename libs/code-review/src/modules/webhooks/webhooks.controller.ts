import { Headers, Req } from '@nestjs/common';
import { ApiEndpoint, ApiResource, type ApiRequest } from '@brujula/http';
import { receiveDelivery, WEBHOOKS } from '@/modules/webhooks/webhooks.docs';
import { WebhooksService } from '@/modules/webhooks/webhooks.service';

@ApiResource(WEBHOOKS)
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @ApiEndpoint(receiveDelivery)
  receive(
    @Req() request: ApiRequest,
    @Headers('x-hub-signature-256') signature?: string,
    @Headers('x-github-delivery') id?: string,
    @Headers('x-github-event') event?: string,
  ) {
    return this.webhooks.receive({ signature, id, event }, request.rawBody, request.body);
  }
}
