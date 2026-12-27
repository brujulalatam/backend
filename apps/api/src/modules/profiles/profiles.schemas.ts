import { doc, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import type { Profile, ProfileInput } from '@/modules/profiles/profiles.interfaces';
import { wallet } from '@/modules/shared/fields';

export const ProfileSchema = z
  .object({
    wallet: wallet('Whose profile it is.'),
    display_name: doc(z.string(), 'The name it goes by. Empty until it is saved.', 'Ana'),
    email: doc(z.string(), 'Empty when there is none.', 'ana@example.com'),
    role: doc(z.string(), 'What it does here.', 'client'),
    registered: doc(z.boolean(), 'Whether the wallet ever saved a profile.'),
    created_at: unixTime('When it was saved for the first time.').nullable(),
  })
  .meta({ id: 'Profile' }) satisfies z.ZodType<Profile>;

export const ProfileBody = z.strictObject({
  display_name: text('The name to show.', 'Ana', 80),
  email: doc(z.union([z.literal(''), z.email().max(254)]).default(''), 'Optional; send it empty to remove it.', 'ana@example.com'),
}) satisfies z.ZodType<ProfileInput>;
