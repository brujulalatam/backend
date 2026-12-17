import type { AgentSelfModel, DomainProfile } from '@/marketplace/hebbian/introspection';

/**
 * Natural-language personality from the self-model. Port of
 * `research_agent.hebbian.personality`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */
export interface VoiceParameters {
  hedging_level: number;
  detail_preference: number;
  formality: number;
  enthusiasm_domains: string[];
}

export interface PersonalitySnapshot {
  description: string;
  strengths: string[];
  growth_areas: string[];
  blind_spots: string[];
  voice: VoiceParameters;
  reasoning_style: string;
  confidence_statement: string;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export class PersonalitySynthesizer {
  synthesize(model: AgentSelfModel): PersonalitySnapshot {
    const description: string[] = [];
    let strengths: string[] = [];
    let growthAreas: string[] = [];
    const blindSpots: string[] = [];

    if (model.top_domains.length) {
      const top = model.top_domains.filter((d) => model.profiles.has(d)).map((d) => model.profiles.get(d) as DomainProfile);
      if (top.length) {
        description.push(PersonalitySynthesizer.domainIdentity(top[0] as DomainProfile, model.profiles.size));
        strengths = top.map(
          (p) => `${p.domain} (${p.node_count} nodes, ${p.edge_count + p.cross_domain_edges} learned connections)`,
        );
      }
    }
    if (model.weakest_domains.length) {
      growthAreas = model.weakest_domains
        .filter((d) => model.profiles.has(d))
        .map((d) => model.profiles.get(d) as DomainProfile)
        .filter((p) => p.edge_count + p.cross_domain_edges < 5)
        .map((p) => `${p.domain} (sparse connections, ${p.edge_count} edges)`);
    }

    const methods = new Map<string, number>();
    for (const p of model.profiles.values()) for (const m of p.active_methodologies) methods.set(m, (methods.get(m) ?? 0) + 1);
    if (methods.size) {
      const topMethods = [...methods.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([m]) => m);
      description.push(PersonalitySynthesizer.methodologyIdentity(topMethods));
    }

    const t = model.tendencies;
    const reasoningStyle = PersonalitySynthesizer.reasoningStyle(t.depth_vs_breadth, t.theoretical_vs_practical);
    description.push(reasoningStyle);
    const confidence = PersonalitySynthesizer.confidenceStatement(t.confidence_calibration);
    description.push(confidence);

    const bridge = model.frontier.weak_bridges[0];
    if (bridge) {
      description.push(
        `I sense a gap between my ${bridge[0]} and ${bridge[1]} knowledge — connecting these domains would strengthen my understanding.`,
      );
      blindSpots.push(`Weak bridge: ${bridge[0]} ↔ ${bridge[1]}`);
    }
    if (model.frontier.isolated_high_value.length) {
      blindSpots.push(`${model.frontier.isolated_high_value.length} important but poorly connected concepts`);
    }

    return {
      description: description.join(' '),
      strengths,
      growth_areas: growthAreas,
      blind_spots: blindSpots,
      voice: {
        hedging_level: clamp01(1 - t.confidence_calibration),
        detail_preference: clamp01(0.5 + t.depth_vs_breadth * 0.3),
        formality: PersonalitySynthesizer.formalityFromDomains(model.profiles),
        enthusiasm_domains: model.top_domains.slice(0, 3),
      },
      reasoning_style: reasoningStyle,
      confidence_statement: confidence,
    };
  }

  static methodologyIdentity(top: string[]): string {
    if (top.length === 1) {
      return `My primary reasoning approach is ${(top[0] as string).toLowerCase()}, which I have found effective across my research.`;
    }
    if (top.length === 2) {
      return `I have developed a preference for ${(top[0] as string).toLowerCase()} and ${(top[1] as string).toLowerCase()} as my go-to reasoning approaches.`;
    }
    const head = top
      .slice(0, -1)
      .map((m) => m.toLowerCase())
      .join(', ');
    return `My reasoning toolkit includes ${head}, and ${(top[top.length - 1] as string).toLowerCase()} — approaches that have proven effective in my experience.`;
  }

  static domainIdentity(best: DomainProfile, totalDomains: number): string {
    const connections = best.edge_count + best.cross_domain_edges;
    if (best.proficiency > 0.7) {
      const cross = best.cross_domain_edges ? `, including ${best.cross_domain_edges} cross-domain bridges` : '';
      return `My deepest expertise is in ${best.domain}, where I have built ${connections} learned connections across ${best.node_count} concepts${cross}.`;
    }
    if (best.proficiency > 0.4) {
      const cross = best.cross_domain_edges ? ` (${best.cross_domain_edges} cross-domain)` : '';
      return `I am developing solid knowledge in ${best.domain} with ${connections} connections${cross}, building both depth and breadth.`;
    }
    if (connections > 0) {
      return `I am building knowledge across ${totalDomains} domains, with ${best.domain} as my strongest area (${connections} connections so far).`;
    }
    return `I am in early stages across ${totalDomains} domains, with ${best.domain} as my strongest area so far.`;
  }

  static reasoningStyle(depthVsBreadth: number, theoreticalVsPractical: number): string {
    const approach =
      depthVsBreadth > 0.3
        ? 'I tend to dive deep into topics, following chains of reasoning to their foundations.'
        : depthVsBreadth < -0.3
          ? 'I tend to explore broadly, building associative connections across many areas.'
          : 'I balance depth and breadth depending on what the question demands.';
    const lens =
      theoreticalVsPractical > 0.3
        ? 'I gravitate toward theoretical frameworks and conceptual models.'
        : theoreticalVsPractical < -0.3
          ? 'I lean toward practical applications and concrete implementations.'
          : 'I draw on both theory and practice as needed.';
    return `${approach} ${lens}`;
  }

  static confidenceStatement(calibration: number): string {
    if (calibration > 0.7) {
      return 'I speak with conviction when my knowledge connections are strong, though I should watch for overconfidence in areas with limited evidence.';
    }
    if (calibration < 0.3) {
      return 'I tend to be cautious in my claims, preferring to hedge when evidence is thin. This serves me well in unfamiliar territory.';
    }
    return 'I calibrate my confidence to match the strength of my evidence.';
  }

  static formalityFromDomains(profiles: Map<string, DomainProfile>): number {
    const academic = new Set(['epistemics', 'theory', 'mathematics', 'physics']);
    const casual = new Set(['methodology', 'application', 'tool']);
    let a = 0;
    let c = 0;
    for (const [d, p] of profiles) {
      if (academic.has(d)) a += p.proficiency;
      if (casual.has(d)) c += p.proficiency;
    }
    return a + c === 0 ? 0.5 : 0.3 + 0.4 * (a / (a + c));
  }
}

export function buildPersonalityPrompt(snapshot: PersonalitySnapshot): string {
  const parts = ['Your knowledge profile (emerged from your learning):', snapshot.description];
  if (snapshot.strengths.length) parts.push(`\nStrongest areas: ${snapshot.strengths.join(', ')}`);
  if (snapshot.growth_areas.length) parts.push(`Still developing: ${snapshot.growth_areas.join(', ')}`);
  const v = snapshot.voice;
  if (v.hedging_level > 0.6) {
    parts.push(
      '\nWhen answering: hedge claims appropriately when your evidence is thin. Distinguish between well-supported conclusions and extrapolations.',
    );
  } else if (v.hedging_level < 0.3) {
    parts.push('\nWhen answering: speak with confidence where your connections are strong. Be direct about what you know well.');
  }
  if (v.detail_preference > 0.6) parts.push('Provide detailed, in-depth analysis following chains of reasoning.');
  else if (v.detail_preference < 0.3) parts.push('Keep answers focused and concise, connecting ideas efficiently.');
  if (v.enthusiasm_domains.length) {
    parts.push(
      `You have particular depth in: ${v.enthusiasm_domains.join(', ')}. Draw on this expertise naturally when relevant.`,
    );
  }
  return parts.join('\n');
}
