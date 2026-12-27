import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Person } from '@/access/access.service';
import { CurrentPerson } from '@/access/person.guard';
import { decidePerson, getMe, getPerson, listPeople, PEOPLE } from '@/modules/people/people.docs';
import { PeopleService } from '@/modules/people/people.service';

@UnavailableActions({
  create: 'People are not added by hand: they sign in with GitHub and wait to be approved.',
  remove: 'People are not deleted, or they could come back as new: set their status to blocked.',
})
@ApiResource(PEOPLE)
export class PeopleController {
  constructor(private readonly people: PeopleService) {}

  @ApiEndpoint(getMe)
  me(@CurrentPerson() person: Person) {
    return this.people.me(person);
  }

  @ApiEndpoint(listPeople)
  list(@Input() { query }: InputOf<typeof listPeople>) {
    return this.people.list(query);
  }

  @ApiEndpoint(getPerson)
  get(@Input() { params }: InputOf<typeof getPerson>) {
    return this.people.get(params.id);
  }

  @ApiEndpoint(decidePerson)
  decide(@CurrentPerson() person: Person, @Input() { params, body }: InputOf<typeof decidePerson>) {
    return this.people.decide(params.id, body.status, person.user.login);
  }
}
