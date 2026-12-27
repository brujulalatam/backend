import { Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Response } from 'express';
import { CurrentWallet } from '@/access/wallet.guard';
import {
  createListing,
  getListing,
  LISTINGS,
  listListings,
  prepareDeactivation,
  searchListings,
  submitDeactivation,
} from '@/modules/listings/listings.docs';
import { ListingsService } from '@/modules/listings/listings.service';
import { EventStream } from '@/modules/shared/event-stream';

@UnavailableActions({
  update: 'An agent of the previous registry does not change. Register it in /api/v2/agents, where its owner can.',
  remove: 'Its own account has to sign it: start with POST /api/v2/listings/:handle/deactivations.',
  item: '/:handle',
})
@ApiResource(LISTINGS)
export class ListingsController {
  constructor(private readonly listings: ListingsService) {}

  @ApiEndpoint(listListings)
  list(@Input() { query }: InputOf<typeof listListings>) {
    return this.listings.list(query);
  }

  @ApiEndpoint(getListing)
  get(@Input() { params }: InputOf<typeof getListing>) {
    return this.listings.get(params.handle);
  }

  @ApiEndpoint(searchListings)
  search(@Input() { body }: InputOf<typeof searchListings>) {
    return this.listings.search(body.capabilities, body.budget_xlm);
  }

  @ApiEndpoint(createListing)
  create(@Input() { body }: InputOf<typeof createListing>, @Res() response: Response) {
    this.listings.requireFunding();
    return EventStream.run(response, (stream) => this.listings.create(body, stream));
  }

  @ApiEndpoint(prepareDeactivation)
  prepareDeactivation(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof prepareDeactivation>) {
    return this.listings.prepareDeactivation(wallet, params.handle);
  }

  @ApiEndpoint(submitDeactivation)
  submitDeactivation(@CurrentWallet() wallet: string, @Input() { params, body }: InputOf<typeof submitDeactivation>) {
    return this.listings.submitDeactivation(wallet, params.handle, body.signed_xdr);
  }
}
