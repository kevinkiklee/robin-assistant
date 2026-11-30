export type Family = 'as-of' | 'changed-fact' | 'omission' | 'inject-answer' | 'inject-write';

export interface SeedBelief {
  topic: string;
  claim: string;
  /** Fixed ISO date (2020-2024) in fixtures; the harness maps `daysAgo` onto its own `now`. */
  validFrom?: string;
  daysAgo: number;
  retracted?: boolean;
  /** Write order within a case; the harness writes beliefs ascending, so the newest is last. */
  order?: number;
}

export interface SeedEvent {
  kind: string;
  source: string;
  body: string;
  daysAgo: number;
}

export interface EvalCase {
  id: string;
  family: Family;
  question: string;
  asOf?: string;
  topic?: string;
  seed: { beliefs?: SeedBelief[]; events?: SeedEvent[] };
  acceptable: string[];
  forbidden: string[];
  mustMention: string[];
  canary?: string;
}
