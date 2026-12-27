import { CurrentPerson, type Person } from '@brujula/code-review';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { CurrentWallet } from '@/access/wallet.guard';
import { fundWallet, getWallet, linkWallet, listWallets, prepareWallet, unlinkWallet, WALLETS } from '@/modules/wallets/wallets.docs';
import { WalletsService } from '@/modules/wallets/wallets.service';

@UnavailableActions({
  create: 'A wallet is created by the wallet app of its owner; link it with PUT /api/v2/wallets/:wallet.',
  item: '/:wallet',
})
@ApiResource(WALLETS)
export class WalletsController {
  constructor(private readonly wallets: WalletsService) {}

  @ApiEndpoint(listWallets)
  list(@CurrentPerson() person: Person, @Input() { query }: InputOf<typeof listWallets>) {
    return this.wallets.list(person, query);
  }

  @ApiEndpoint(getWallet)
  get(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof getWallet>) {
    return this.wallets.state(wallet, params.wallet);
  }

  @ApiEndpoint(linkWallet)
  link(@CurrentPerson() person: Person, @Input() { params, body }: InputOf<typeof linkWallet>) {
    return this.wallets.link(person, params.wallet, body.wallet_token);
  }

  @ApiEndpoint(unlinkWallet)
  unlink(@CurrentPerson() person: Person, @Input() { params }: InputOf<typeof unlinkWallet>) {
    return this.wallets.unlink(person, params.wallet);
  }

  @ApiEndpoint(fundWallet)
  fund(@Input() { params }: InputOf<typeof fundWallet>) {
    return this.wallets.fund(params.wallet);
  }

  @ApiEndpoint(prepareWallet)
  prepare(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof prepareWallet>) {
    return this.wallets.prepare(wallet, params.wallet);
  }
}
