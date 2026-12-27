import { defineEndpoint } from '@brujula/http';
import { ADMIN, PERSON } from '@/access/policies';
import { DecisionBody, MeSchema, PeoplePage, PeopleQuery, PersonParams } from '@/modules/people/people.schemas';
import { PersonSchema } from '@/modules/shared/schemas';

export const PEOPLE = {
  path: 'people',
  title: 'People',
  description:
    'Who may use the agents. Whoever signs in with GitHub, or installs Lyzard, starts on the waitlist until an administrator approves them.',
};

export const getMe = defineEndpoint({
  method: 'GET',
  path: '/me',
  summary: 'Who is signed in',
  description: 'The person of the session and what they may use. It is how the dashboard tells somebody that they are on the waitlist.',
  access: PERSON,
  answer: MeSchema,
  message: 'The signed-in person',
});

export const listPeople = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'List the people',
  description: 'Everyone but the administrators, those waiting first, with the accounts where each one installed Lyzard.',
  access: ADMIN,
  query: PeopleQuery,
  answer: PeoplePage,
  message: 'The people',
});

export const getPerson = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'See a person',
  description: 'One person, by their numeric id on GitHub: the user name can change hands, the id cannot.',
  access: ADMIN,
  params: PersonParams,
  answer: PersonSchema,
  message: 'The person',
  errors: ['not_found'],
});

export const decidePerson = defineEndpoint({
  method: 'PATCH',
  path: '/:id',
  summary: 'Approve or block a person',
  description: 'Takes effect at once, also for the wallets they linked and the accounts where they installed Lyzard.',
  access: ADMIN,
  params: PersonParams,
  body: DecisionBody,
  answer: PersonSchema,
  message: 'Decision saved',
  errors: ['not_found', 'person_is_admin'],
});
