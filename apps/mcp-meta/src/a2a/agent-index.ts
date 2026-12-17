import type { AgentCard, AuthSchemeInfo, Skill } from '@/a2a/types';
import type { Logger } from '@/common/logger';
import { discardLogger } from '@/common/logger';
import type { PodSpec } from '@/registry/manifest';
import type { Registry } from '@/registry/registry';

interface SkillMapping {
  podName: string;
  toolFQNs: string[];
}

interface SkillEmbedding {
  skillID: string;
  text: string;
  embedding: number[];
}

/** Embedding requests have no timeout in Go; a stuck endpoint would block startup, so the port caps them. */
export const EMBEDDING_TIMEOUT_MS = 10_000;

export const EMBEDDING_MODEL = 'text-embedding-qwen3-embedding-0.6b';

/** Maps A2A skills to tools and classifies free-text intents (Go: a2a.AgentIndex). */
export class AgentIndex {
  readonly skills = new Map<string, SkillMapping>();
  private readonly cards = new Map<string, AgentCard>();
  private readonly embeddings: SkillEmbedding[] = [];
  private embeddingsReady = false;
  private readonly embeddingURL: string;

  constructor(
    registry: Registry,
    embeddingURL = '',
    private readonly logger: Logger = discardLogger(),
  ) {
    this.embeddingURL = embeddingURL.replace(/\/$/, '');
    for (const spec of registry.allAgentPods()) this.indexPod(spec);
  }

  /** Builds the index and pre-computes skill embeddings when an embedding URL is set. */
  static async create(registry: Registry, embeddingURL: string, logger?: Logger): Promise<AgentIndex> {
    const idx = new AgentIndex(registry, embeddingURL, logger);
    if (idx.embeddingURL !== '') await idx.precomputeEmbeddings();
    return idx;
  }

  async precomputeEmbeddings(): Promise<void> {
    this.logger.info('embedding skills for intent classification', { url: this.embeddingURL });
    for (const card of this.cards.values()) {
      for (const skill of card.skills ?? []) {
        let text = `${skill.name}: ${skill.description}`;
        if (skill.examples && skill.examples.length > 0) text += '. Examples: ' + skill.examples.join(', ');
        let vec: number[];
        try {
          vec = await this.embed(text);
        } catch (err) {
          this.logger.warn('failed to embed skill, falling back to keyword matching', { skill: skill.id, error: (err as Error).message });
          return;
        }
        this.logger.info('embedded skill', { skill: skill.id, dimensions: vec.length });
        this.embeddings.push({ skillID: skill.id, text, embedding: vec });
      }
    }
    if (this.embeddings.length > 0) {
      this.embeddingsReady = true;
      this.logger.info('intent classification ready', { skills_embedded: this.embeddings.length, method: 'cosine_similarity' });
    }
  }

  async embed(text: string): Promise<number[]> {
    let data: string;
    try {
      const resp = await fetch(this.embeddingURL + '/embeddings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: text, model: EMBEDDING_MODEL }),
        signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
      });
      data = await resp.text();
    } catch (err) {
      throw new Error(`embedding request: ${(err as Error).message}`, { cause: err });
    }
    let result: { data?: { embedding?: number[] }[] };
    try {
      result = JSON.parse(data);
    } catch (err) {
      throw new Error(`parse embedding: ${(err as Error).message}`, { cause: err });
    }
    if (!result || !Array.isArray(result.data) || result.data.length === 0) throw new Error('no embedding returned');
    return result.data[0].embedding ?? [];
  }

  private indexPod(spec: PodSpec): void {
    if (!spec.agentCard) return;
    this.cards.set(spec.name, buildCard(spec));
    for (const skill of spec.skills ?? []) {
      this.skills.set(skill.id, { podName: spec.name, toolFQNs: skill.mapToTools.map((t) => `${spec.name}.${t}`) });
    }
  }

  /** The first tool mapped to the skill. */
  resolveSkill(skillID: string): string {
    const mapping = this.skills.get(skillID);
    if (!mapping) throw new Error(`skill not found: ${skillID}`);
    if (mapping.toolFQNs.length === 0) throw new Error(`skill ${skillID} has no mapped tools`);
    return mapping.toolFQNs[0];
  }

  getCard(podName: string): AgentCard | undefined {
    return this.cards.get(podName);
  }

  /** One card aggregating every agent's skills, served at /.well-known/agent-card.json. */
  compositeCard(baseURL: string): AgentCard | undefined {
    if (this.cards.size === 0) return undefined;
    const composite: AgentCard = {
      name: 'MCP-Meta Agent',
      description: 'Polyglot agent orchestrator',
      url: baseURL,
      version: '1.0.0',
      protocolVersion: '1.0.0',
      defaultInputModes: ['text'],
      defaultOutputModes: ['text'],
      skills: null,
    };
    let allSkills: Skill[] | null = null;
    let streaming = false;
    let pushNotifications = false;
    for (const card of this.cards.values()) {
      if (card.skills && card.skills.length > 0) allSkills = [...(allSkills ?? []), ...card.skills];
      if (card.capabilities?.streaming) streaming = true;
      if (card.capabilities?.pushNotifications) pushNotifications = true;
      if (!composite.provider && card.provider) composite.provider = card.provider;
      if (!composite.authentication && card.authentication) composite.authentication = card.authentication;
    }
    composite.skills = allSkills;
    composite.capabilities = { ...(streaming ? { streaming } : {}), ...(pushNotifications ? { pushNotifications } : {}) };
    return composite;
  }

  async classifyIntent(text: string): Promise<string> {
    if (this.skills.size === 0) return '';
    if (this.embeddingsReady) {
      const skillID = await this.classifyByEmbedding(text);
      if (skillID !== '') return skillID;
    }
    return this.classifyByKeywords(text);
  }

  private async classifyByEmbedding(text: string): Promise<string> {
    let queryVec: number[];
    try {
      queryVec = await this.embed(text);
    } catch (err) {
      this.logger.warn('failed to embed query, falling back to keywords', { error: (err as Error).message });
      return '';
    }
    let bestID = '';
    let bestSim = 0;
    for (const se of this.embeddings) {
      const sim = cosineSimilarity(queryVec, se.embedding);
      if (sim > bestSim) {
        bestSim = sim;
        bestID = se.skillID;
      }
    }
    this.logger.info('intent classified', { query: text.slice(0, 60), matched_skill: bestID, similarity: bestSim.toFixed(3) });
    if (bestSim < 0.3 && this.skills.has('deep-research')) return 'deep-research';
    return bestID;
  }

  classifyByKeywords(text: string): string {
    const lower = text.toLowerCase();
    const patterns: [string, string[]][] = [
      ['content-write', ['write', 'blog', 'article', 'post', 'draft', 'essay']],
      ['competitive-intel', ['intel', 'competitor', 'competitive', 'versus', ' vs ']],
      ['trend-watch', ['trend', 'trending', 'monitor']],
    ];
    for (const [skillID, keywords] of patterns) {
      if (!this.skills.has(skillID)) continue;
      if (keywords.some((kw) => lower.includes(kw))) return skillID;
    }
    if (this.skills.has('deep-research')) return 'deep-research';
    const first = this.skills.keys().next();
    return first.done ? '' : first.value;
  }

  /** Any skill id (Go returns a random map key). */
  anySkill(): string {
    const first = this.skills.keys().next();
    return first.done ? '' : first.value;
  }

  hasAgents(): boolean {
    return this.cards.size > 0;
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/** Lower-cased alphanumeric words longer than two characters. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
}

export function buildCard(spec: PodSpec): AgentCard {
  const ac = spec.agentCard!;
  const card: AgentCard = {
    name: ac.name,
    description: ac.description,
    url: ac.url ?? '',
    version: ac.version ?? '',
    defaultInputModes: ac.defaultInputModes ?? ['text'],
    defaultOutputModes: ac.defaultOutputModes ?? ['text'],
    skills: [],
  };
  if (ac.provider) card.provider = { organization: ac.provider.organization, ...(ac.provider.url ? { url: ac.provider.url } : {}) };
  if (ac.capabilities) {
    card.capabilities = {
      ...(ac.capabilities.streaming ? { streaming: true } : {}),
      ...(ac.capabilities.pushNotifications ? { pushNotifications: true } : {}),
    };
  }
  if (ac.authentication) {
    card.authentication = {
      schemes: ac.authentication.schemes.map((s): AuthSchemeInfo => ({ scheme: s.scheme, ...(s.bearerFormat ? { bearerFormat: s.bearerFormat } : {}) })),
    };
  }
  card.skills = (spec.skills ?? []).map((sd) => ({
    id: sd.id,
    name: sd.name,
    description: sd.description,
    ...(sd.tags && sd.tags.length > 0 ? { tags: sd.tags } : {}),
    ...(sd.examples && sd.examples.length > 0 ? { examples: sd.examples } : {}),
  }));
  return card;
}

/** Serializes a card in Go field order. */
export function agentCardToJSON(card: AgentCard): Record<string, unknown> {
  const out: Record<string, unknown> = { name: card.name, description: card.description, url: card.url, version: card.version };
  if (card.protocolVersion) out.protocolVersion = card.protocolVersion;
  if (card.provider) out.provider = card.provider;
  if (card.documentationUrl) out.documentationUrl = card.documentationUrl;
  if (card.capabilities) out.capabilities = card.capabilities;
  if (card.authentication) out.authentication = card.authentication;
  out.defaultInputModes = card.defaultInputModes;
  out.defaultOutputModes = card.defaultOutputModes;
  out.skills = card.skills;
  return out;
}
