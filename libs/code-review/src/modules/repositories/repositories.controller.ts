import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Person } from '@/access/access.service';
import { CurrentPerson } from '@/access/person.guard';
import { getRepository, listRepositories, REPOSITORIES, requestReview } from '@/modules/repositories/repositories.docs';
import { RepositoriesService } from '@/modules/repositories/repositories.service';

@UnavailableActions({
  item: '/:owner/:repo',
  create: 'Repositories come from GitHub: install Lyzard on them there.',
  update: 'A repository is changed on GitHub.',
  remove: 'To take Lyzard out of a repository, change its installation on GitHub.',
})
@ApiResource(REPOSITORIES)
export class RepositoriesController {
  constructor(private readonly repositories: RepositoriesService) {}

  @ApiEndpoint(listRepositories)
  list(@CurrentPerson() person: Person, @Input() { query }: InputOf<typeof listRepositories>) {
    return this.repositories.list(person.session, query);
  }

  @ApiEndpoint(getRepository)
  get(@CurrentPerson() person: Person, @Input() { params }: InputOf<typeof getRepository>) {
    return this.repositories.view(person.session, params.owner, params.repo);
  }

  @ApiEndpoint(requestReview)
  review(@CurrentPerson() person: Person, @Input() { params }: InputOf<typeof requestReview>) {
    return this.repositories.requestReview(person.session, params.owner, params.repo, params.number);
  }
}
