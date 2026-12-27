import { ApiEndpoint, ApiResource, UnavailableActions } from '@brujula/http';
import { getKnowledge, getKnowledgeGraph, KNOWLEDGE } from '@/modules/knowledge/knowledge.docs';
import { KnowledgeService } from '@/modules/knowledge/knowledge.service';

@UnavailableActions({
  create: 'Agents write it as they work: it cannot be added to by hand.',
  update: 'Agents write it as they work: it cannot be changed by hand.',
  remove: 'What is not used fades on its own.',
  item: '/',
})
@ApiResource(KNOWLEDGE)
export class KnowledgeController {
  constructor(private readonly knowledge: KnowledgeService) {}

  @ApiEndpoint(getKnowledge)
  summary() {
    return this.knowledge.summary();
  }

  @ApiEndpoint(getKnowledgeGraph)
  graph() {
    return this.knowledge.graph();
  }
}
