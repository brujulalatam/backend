import { doc, PageQuery, pageSchema } from '@brujula/http';
import { z } from 'zod';
import type { Me } from '@/modules/people/people.interfaces';
import { accessStatus, PersonSchema, UserSchema } from '@/modules/shared/schemas';

export const MeSchema = z
  .object({
    user: UserSchema,
    access: doc(
      z.object({
        status: accessStatus,
        admin: doc(z.boolean(), 'Whether they decide about the others.'),
        pending: doc(z.number().int(), 'How many people wait for a decision. Always 0 for who is not an administrator.', 2),
      }),
      'What they may use.',
    ),
  })
  .meta({ id: 'Me' }) satisfies z.ZodType<Me>;

export const PersonParams = z.object({
  id: doc(z.string().regex(/^[1-9]\d{0,14}$/).transform(Number), 'The numeric id of the person on GitHub.', '583231'),
});

export const PeopleQuery = PageQuery.extend({
  status: doc(z.enum(['pending', 'approved', 'blocked']).optional(), 'Only the people in this state.', 'pending'),
});

export const PeoplePage = pageSchema(PersonSchema).meta({ id: 'PeoplePage' });

export const DecisionBody = z.strictObject({
  status: doc(z.enum(['approved', 'blocked']), '`approved` lets them use the agents; `blocked` takes it away at once.', 'approved'),
});
