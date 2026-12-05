'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Globe, Loader2, Quote, RefreshCw, Lightbulb } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api, ApiClientError } from '@/lib/api';
import { queryKeys } from '@/lib/query-client';
import type { MarketInsight, ScoreBreakdown, ScoringWeights } from '@/types/api';

export const DEFAULT_WEIGHTS: ScoringWeights = { skills: 35, experience: 30, cvQuality: 20, marketFit: 15 };

const LABELS: Record<keyof ScoringWeights, { title: string; hint: string }> = {
  skills: { title: 'Skill match', hint: 'Required skills, counting equivalent tools' },
  experience: { title: 'Related experience', hint: 'Same field or domain, even with different tools' },
  cvQuality: { title: 'CV substance', hint: 'Quantified achievements, clear ownership, consistency' },
  marketFit: { title: 'Market fit', hint: 'Against what current listings for this role ask' },
};
const KEYS = Object.keys(LABELS) as Array<keyof ScoringWeights>;

/** Four weight inputs; they need not add up to 100, the share of each is shown. */
export function WeightsEditor({
  value,
  onChange,
  disabled,
}: {
  value: ScoringWeights;
  onChange: (w: ScoringWeights) => void;
  disabled?: boolean;
}) {
  const total = KEYS.reduce((s, k) => s + value[k], 0);
  return (
    <div className="space-y-2">
      <Label className="text-zinc-300">Scoring weights</Label>
      <div className="grid grid-cols-2 gap-3">
        {KEYS.map((k) => (
          <div key={k} className="space-y-1">
            <label htmlFor={`w-${k}`} className="text-xs text-zinc-400" title={LABELS[k].hint}>
              {LABELS[k].title}
              <span className="ml-1 text-zinc-500">
                ({total > 0 ? Math.round((value[k] / total) * 100) : 0}%)
              </span>
            </label>
            <Input
              id={`w-${k}`}
              type="number"
              min={0}
              max={100}
              value={value[k]}
              disabled={disabled}
              onChange={(e) =>
                onChange({ ...value, [k]: Math.min(100, Math.max(0, Math.round(Number(e.target.value) || 0))) })
              }
              className="bg-zinc-800 border-zinc-700 text-white"
            />
          </div>
        ))}
      </div>
      {total === 0 && <p className="text-xs text-red-400">At least one weight must be above 0.</p>}
    </div>
  );
}

const barColor = (score: number) =>
  score >= 75 ? 'bg-emerald-500' : score >= 50 ? 'bg-amber-500' : 'bg-red-500';

/** Per-component scores with the CV sentences behind them, plus the recruiter insights. */
export function ScoreBreakdownView({ breakdown }: { breakdown: ScoreBreakdown }) {
  const total = KEYS.reduce((s, k) => s + (breakdown.weights?.[k] ?? 0), 0) || 1;
  return (
    <div className="space-y-4">
      {breakdown.insights?.length > 0 && (
        <div className="rounded-lg border border-violet-500/20 bg-violet-500/5 p-3 space-y-1.5">
          <p className="flex items-center gap-1.5 text-sm font-medium text-violet-300">
            <Lightbulb className="w-4 h-4" /> Insights
          </p>
          <ul className="list-disc pl-5 space-y-1 text-sm text-zinc-300">
            {breakdown.insights.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </div>
      )}
      {KEYS.map((k) => {
        const c = breakdown.components?.[k];
        if (!c) return null;
        const share = Math.round(((breakdown.weights?.[k] ?? 0) / total) * 100);
        return (
          <div key={k} className="space-y-1.5">
            <div className="flex items-baseline justify-between text-sm">
              <span className="font-medium text-zinc-200">
                {LABELS[k].title} <span className="text-xs text-zinc-500">weight {share}%</span>
              </span>
              <span className="text-zinc-300">{c.score}/100</span>
            </div>
            <div className="h-1.5 rounded bg-zinc-800">
              <div className={`h-1.5 rounded ${barColor(c.score)}`} style={{ width: `${c.score}%` }} />
            </div>
            <p className="text-xs text-zinc-400">{c.rationale}</p>
            {c.evidence?.map((q, i) => (
              <p key={i} className="flex gap-1.5 text-xs italic text-zinc-500">
                <Quote className="w-3 h-3 shrink-0 mt-0.5" />
                {q}
              </p>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** What current job listings ask for this role, with the sources Google Search returned. */
export function MarketInsightCard({ jobId, insight }: { jobId: string; insight?: MarketInsight | null }) {
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => api.jobs.refreshMarketInsight(jobId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.jobs.detail(jobId) }),
    onError: (err) =>
      toast.error(err instanceof ApiClientError ? err.message : 'Could not load the market reference'),
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-1.5 font-medium text-white">
          <Globe className="w-4 h-4 text-violet-400" /> Market reference
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
          className="border-zinc-700 text-zinc-300 gap-1.5"
        >
          {refresh.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          {insight ? 'Refresh' : 'Generate'}
        </Button>
      </div>
      {!insight ? (
        <p className="text-sm text-zinc-500">
          Searching current listings (JobStreet, LinkedIn, Glints…) for this role. It appears here in a few
          seconds; press Generate if it does not.
        </p>
      ) : (
        <div className="space-y-3 text-sm">
          <p className="text-zinc-300">{insight.summary}</p>
          {insight.typicalExperience && (
            <p className="text-zinc-400">
              Typical experience: <span className="text-zinc-200">{insight.typicalExperience}</span>
            </p>
          )}
          {insight.typicalQualifications.length > 0 && (
            <ul className="list-disc pl-5 space-y-0.5 text-zinc-400">
              {insight.typicalQualifications.map((q, i) => (
                <li key={i}>{q}</li>
              ))}
            </ul>
          )}
          {insight.commonSkills.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {insight.commonSkills.map((s) => (
                <span key={s} className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                  {s}
                </span>
              ))}
            </div>
          )}
          {insight.sources.length > 0 && (
            <p className="text-xs text-zinc-500">
              Sources:{' '}
              {insight.sources.map((s, i) => (
                <span key={s.url}>
                  {i > 0 && ', '}
                  <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-violet-400 hover:underline">
                    {s.title || 'link'}
                  </a>
                </span>
              ))}
            </p>
          )}
          {insight.grounded === false && (
            <p className="text-xs text-amber-400/80">
              Based on the AI&apos;s general knowledge: live Google Search was unavailable, so there are no sources.
            </p>
          )}
          {insight.searchQueries.length > 0 && (
            <p className="text-xs text-zinc-500">
              Google searches:{' '}
              {insight.searchQueries.map((q, i) => (
                <span key={q}>
                  {i > 0 && ' · '}
                  <a
                    href={`https://www.google.com/search?q=${encodeURIComponent(q)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline"
                  >
                    {q}
                  </a>
                </span>
              ))}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
