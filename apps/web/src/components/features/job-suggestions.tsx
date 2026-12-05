'use client';

import { useMutation } from '@tanstack/react-query';
import { Loader2, Plus, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { api, ApiClientError } from '@/lib/api';

/**
 * "Suggest with AI" for the job form: skills to add (one click each), a description draft, typical requirements.
 * Nothing changes until the recruiter clicks; suggestions already in the form disappear from the list.
 */
export function JobSuggestions({
  title,
  description,
  location,
  skills,
  onAddSkill,
  onUseDescription,
  disabled,
}: {
  title: string;
  description: string;
  location?: string;
  skills: string[];
  onAddSkill: (skill: string) => void;
  onUseDescription: (text: string) => void;
  disabled?: boolean;
}) {
  const suggest = useMutation({
    mutationFn: () =>
      api.jobs.suggest({
        title: title.trim(),
        description: description.trim() || undefined,
        location: location?.trim() || undefined,
        requiredSkills: skills,
      }),
    onError: (err) => toast.error(err instanceof ApiClientError ? err.message : 'Could not get AI suggestions'),
  });

  const have = new Set(skills.map((s) => s.trim().toLowerCase()));
  const result = suggest.data;
  const open = result?.skills.filter((s) => !have.has(s.name.toLowerCase())) ?? [];
  const core = open.filter((s) => s.priority === 'core');
  const canAsk = title.trim().length >= 2 && !disabled && !suggest.isPending;

  return (
    <div className="space-y-3 rounded-lg border border-violet-500/20 bg-violet-500/5 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-400">
          {title.trim().length < 2
            ? 'Type a job title, then let AI suggest skills and a description.'
            : description.trim()
              ? 'AI can suggest missing skills and polish your description.'
              : 'AI can suggest skills and draft a description for this role.'}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canAsk}
          onClick={() => suggest.mutate()}
          className="shrink-0 gap-1.5 border-violet-500/40 text-violet-300 hover:bg-violet-500/10"
        >
          {suggest.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {result ? 'Suggest again' : 'Suggest with AI'}
        </Button>
      </div>

      {result && (
        <div className="space-y-3 text-sm" aria-live="polite">
          {result.summary && <p className="text-zinc-300">{result.summary}</p>}

          {open.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-zinc-400">Skills listings usually ask for (click to add)</p>
                {core.length > 1 && (
                  <button
                    type="button"
                    onClick={() => core.forEach((s) => onAddSkill(s.name))}
                    className="text-xs text-violet-400 hover:underline"
                  >
                    Add all core ({core.length})
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {open.map((s) => (
                  <button
                    key={s.name}
                    type="button"
                    title={s.reason}
                    onClick={() => onAddSkill(s.name)}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors hover:bg-zinc-800 ${
                      s.priority === 'core' ? 'border-violet-500/50 text-violet-200' : 'border-zinc-700 text-zinc-300'
                    }`}
                  >
                    <Plus className="h-3 w-3" />
                    {s.name}
                    {s.priority === 'core' && <span className="text-[10px] text-violet-400">core</span>}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            result.skills.length > 0 && <p className="text-xs text-emerald-400">All suggested skills are in your list.</p>
          )}

          {result.description && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-zinc-400">
                {description.trim() ? 'Polished description' : 'Description draft'}
              </p>
              <p className="max-h-40 overflow-y-auto whitespace-pre-line rounded border border-zinc-800 bg-zinc-900/60 p-2 text-xs text-zinc-300">
                {result.description}
              </p>
              {description.trim() === result.description.trim() ? (
                <p className="text-xs text-emerald-400">✓ In use as the job description</p>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => onUseDescription(result.description)}
                  className="h-7 px-2 text-xs text-violet-300 hover:bg-violet-500/10"
                >
                  {description.trim() ? 'Replace my description with this' : 'Use this description'}
                </Button>
              )}
            </div>
          )}

          {(result.qualifications.length > 0 || result.typicalExperience) && (
            <div className="text-xs text-zinc-400">
              {result.typicalExperience && (
                <p>
                  Typical experience: <span className="text-zinc-200">{result.typicalExperience}</span>
                </p>
              )}
              {result.qualifications.length > 0 && (
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {result.qualifications.map((q) => (
                    <li key={q}>{q}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <p className="text-[11px] text-zinc-500">
            Based on the AI&apos;s knowledge of typical listings, not a live search. Check before publishing.
          </p>
        </div>
      )}
    </div>
  );
}
