import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { CurrentWallet } from '@/access/wallet.guard';
import { deleteProfile, getProfile, PROFILES, saveProfile } from '@/modules/profiles/profiles.docs';
import { ProfilesService } from '@/modules/profiles/profiles.service';

@UnavailableActions({
  list: 'Profiles are private: a wallet only sees its own, at /api/v2/profiles/me.',
  create: 'Save yours with PUT /api/v2/profiles/me.',
})
@ApiResource(PROFILES)
export class ProfilesController {
  constructor(private readonly profiles: ProfilesService) {}

  @ApiEndpoint(getProfile)
  get(@CurrentWallet() wallet: string) {
    return this.profiles.get(wallet);
  }

  @ApiEndpoint(saveProfile)
  save(@CurrentWallet() wallet: string, @Input() { body }: InputOf<typeof saveProfile>) {
    return this.profiles.save(wallet, body);
  }

  @ApiEndpoint(deleteProfile)
  remove(@CurrentWallet() wallet: string) {
    return this.profiles.remove(wallet);
  }
}
