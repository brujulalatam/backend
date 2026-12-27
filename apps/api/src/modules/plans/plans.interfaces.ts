/** A file somebody attached so the planner knows more about the project. */
export interface ContextFile {
  name: string;
  content: string;
}

export interface SkippedFile {
  name: string;
  reason: string;
}

/** The field names are the ones the planner agent writes: a plan travels back to it as it came. */
export interface Plan {
  version: number;
  objective: string;
  scope: { included: string[]; excluded: string[] };
  milestones: { name: string; outcome: string }[];
  tasks: { id: string; title: string; milestone: string; dependsOn: string[] }[];
  risks: { statement: string; mitigation: string }[];
  openQuestions: string[];
  doneCriteria: string[];
  status: string;
  revisionOf?: { version: number; feedback: string };
}

export interface PlanResult {
  plan: Plan;
  skipped_files: SkippedFile[];
}

export interface PlanInput {
  brief: string;
  context_files: ContextFile[];
}

export interface RevisionInput {
  plan: Record<string, unknown>;
  feedback: string;
  context_files: ContextFile[];
}
