import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { activateAgent, AGENTS, getAgent, listAgents, registerAgent, updateAgent } from '@/modules/agents/agents.docs';
import { AgentsService } from '@/modules/agents/agents.service';

@UnavailableActions({
  remove: 'The registry keeps every agent, so past jobs can always be read. Pause it with PATCH instead.',
  item: '/:handle',
})
@ApiResource(AGENTS)
export class AgentsController {
  constructor(private readonly agents: AgentsService) {}

  @ApiEndpoint(listAgents)
  list(@Input() { query }: InputOf<typeof listAgents>) {
    return this.agents.list(query);
  }

  @ApiEndpoint(getAgent)
  get(@Input() { params }: InputOf<typeof getAgent>) {
    return this.agents.get(params.handle);
  }

  @ApiEndpoint(registerAgent)
  register(@Input() { body }: InputOf<typeof registerAgent>) {
    return this.agents.register(body);
  }

  @ApiEndpoint(updateAgent)
  update(@Input() { params, body }: InputOf<typeof updateAgent>) {
    return this.agents.update(params.handle, body.profile);
  }

  @ApiEndpoint(activateAgent)
  activate(@Input() { params, body }: InputOf<typeof activateAgent>) {
    return this.agents.setActive(params.handle, body.active);
  }
}
