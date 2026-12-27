import { defineEndpoint } from '@brujula/http';
import { WALLET } from '@/access/policies';
import { ProfileBody, ProfileSchema } from '@/modules/profiles/profiles.schemas';

export const PROFILES = {
  path: 'profiles',
  title: 'Profiles',
  description: 'The name and the email a wallet wants to go by. Each wallet sees and changes only its own.',
};

export const getProfile = defineEndpoint({
  method: 'GET',
  path: '/me',
  summary: 'See my profile',
  description: 'The profile of the wallet signed in. When there is none it answers an empty one with `registered: false`, not an error.',
  access: WALLET,
  answer: ProfileSchema,
  message: 'The profile',
});

export const saveProfile = defineEndpoint({
  method: 'PUT',
  path: '/me',
  summary: 'Save my profile',
  description: 'Creates it the first time and replaces it after that: send both fields every time.',
  access: WALLET,
  limit: '20/hour',
  body: ProfileBody,
  answer: ProfileSchema,
  message: 'Profile saved',
});

export const deleteProfile = defineEndpoint({
  method: 'DELETE',
  path: '/me',
  summary: 'Delete my profile',
  description: 'Forgets the name and the email. Payments and hires stay: they belong to the wallet, not to its profile.',
  access: WALLET,
  message: 'Profile deleted',
});
