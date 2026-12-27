import { Injectable } from '@nestjs/common';
import { TaskStore } from '@/marketplace/store/task-store';
import type { Profile, ProfileInput } from '@/modules/profiles/profiles.interfaces';

@Injectable()
export class ProfilesService {
  constructor(private readonly store: TaskStore) {}

  async get(wallet: string): Promise<Profile> {
    const account = await this.store.getAccount(wallet);
    return account ? profileOf(account) : { wallet, display_name: '', email: '', role: 'client', registered: false, created_at: null };
  }

  async save(wallet: string, { display_name, email }: ProfileInput): Promise<Profile> {
    return profileOf(await this.store.upsertAccount(wallet, display_name, email));
  }

  async remove(wallet: string): Promise<void> {
    await this.store.deleteAccount(wallet);
  }
}

function profileOf(account: Record<string, unknown>): Profile {
  return {
    wallet: String(account.wallet_address),
    display_name: String(account.display_name ?? ''),
    email: String(account.email ?? ''),
    role: String(account.role || 'client'),
    registered: true,
    created_at: Number(account.created_at),
  };
}
