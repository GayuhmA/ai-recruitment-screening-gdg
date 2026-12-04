// Pure scoring helpers for the holistic CV assessment (no AI or DB access, so they are unit-tested).

export const COMPONENTS = ['skills', 'experience', 'cvQuality', 'marketFit'] as const;
export type Component = (typeof COMPONENTS)[number];
export type ScoringWeights = Record<Component, number>;

export type ComponentResult = { score: number; rationale: string; evidence: string[] };
export type Assessment = {
  components: Record<Component, ComponentResult>;
  insights: string[];
  summary: string;
};
/** Stored on JobCandidateMatch.breakdown; the weights are kept so the score can be explained later. */
export type Breakdown = Assessment & { weights: ScoringWeights };

export const DEFAULT_WEIGHTS: ScoringWeights = { skills: 35, experience: 30, cvQuality: 20, marketFit: 15 };

/** A job's stored weights, or the defaults when they are missing, malformed or all zero. */
export function resolveWeights(raw: unknown): ScoringWeights {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_WEIGHTS };
  const r = raw as Record<string, unknown>;
  const ok = COMPONENTS.every((c) => typeof r[c] === 'number' && Number.isFinite(r[c]) && (r[c] as number) >= 0);
  if (!ok || COMPONENTS.every((c) => r[c] === 0)) return { ...DEFAULT_WEIGHTS };
  return Object.fromEntries(COMPONENTS.map((c) => [c, r[c]])) as ScoringWeights;
}

/** Weighted mean of the component scores (each clamped to 0-100), rounded to an integer 0-100. */
export function weightedScore(components: Assessment['components'], weights: ScoringWeights): number {
  const total = COMPONENTS.reduce((s, c) => s + weights[c], 0);
  const sum = COMPONENTS.reduce(
    (s, c) => s + weights[c] * Math.min(100, Math.max(0, Number(components[c]?.score) || 0)),
    0,
  );
  return Math.round(sum / total);
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Drops evidence the model did not take from the CV: a quote must appear in the CV text (case and whitespace ignored). */
export function keepVerbatimQuotes(quotes: string[], cvText: string): string[] {
  const cv = squash(cvText);
  return quotes.filter((q) => typeof q === 'string' && squash(q).length >= 8 && cv.includes(squash(q)));
}
