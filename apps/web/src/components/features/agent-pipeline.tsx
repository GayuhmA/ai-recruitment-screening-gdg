'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useCVStatus } from '@/hooks/useCVs';
import { queryKeys } from '@/lib/query-client';
import type { AgentEvent, AgentRun, CvStatusResponse, StopReason } from '@/types/api';

const REASON: Record<StopReason, string> = {
  completed: 'done',
  judge_rejected: 'judge kept rejecting',
  step_limit: 'too many rounds',
  tool_error: 'AI call failed',
  parse_failed: 'could not read the output',
  invalid_evidence: 'quotes not found in the CV',
  timeout: 'time limit reached',
  budget_exceeded: 'token budget used up',
};

type State = 'idle' | 'running' | 'scored' | 'passed' | 'flagged' | 'rejected' | 'done' | 'failed';
type Node = { worker: string; title: string; meta: string };

const STYLE: Record<State, string> = {
  idle: 'border-zinc-800 bg-zinc-900/40 opacity-60',
  running: 'border-blue-500 bg-blue-500/10 motion-safe:animate-pulse',
  scored: 'border-emerald-600/70 bg-zinc-900',
  passed: 'border-emerald-600/70 bg-zinc-900',
  flagged: 'border-violet-500/70 bg-violet-500/10',
  rejected: 'border-amber-500 bg-amber-500/10',
  done: 'border-emerald-600/70 bg-zinc-900',
  failed: 'border-red-500 bg-red-500/10',
};
const TEXT: Record<State, string> = {
  idle: 'text-zinc-500', running: 'text-blue-400', scored: 'text-emerald-400', passed: 'text-emerald-400',
  flagged: 'text-violet-300', rejected: 'text-amber-400', done: 'text-emerald-400', failed: 'text-red-400',
};
const DOT: Record<State, string> = {
  idle: 'bg-zinc-600', running: 'bg-blue-400 motion-safe:animate-pulse', scored: 'bg-emerald-400', passed: 'bg-emerald-400',
  flagged: 'bg-violet-400', rejected: 'bg-amber-400', done: 'bg-emerald-400', failed: 'bg-red-400',
};

/** Where a worker is now, from its own latest event (the worker writes "running" before each call). */
function stateOf(run: AgentRun, worker: string, nowT: number) {
  const mine = run.events.filter((e) => e.worker === worker);
  const last = mine[mine.length - 1];
  const scored = [...mine].reverse().find((e) => e.status === 'scored');
  const sentBack = [...run.events].reverse().find((e) => e.target === worker && e.status === 'rejected');
  const concerns = mine.filter((e) => e.status === 'critique').length;
  const backAfterScore = sentBack && (!scored || sentBack.t >= scored.t) ? sentBack : undefined;
  let state: State = 'idle';
  let label = run.status === 'done' ? 'did not run' : 'waiting';
  if (last?.status === 'running') {
    state = 'running';
    label = `${last.retry ? `retry ${last.retry} · ` : ''}working… ${Math.max(0, nowT - last.t).toFixed(1)}s`;
  } else if (last?.status === 'stopped') {
    state = last.reason !== 'completed' ? 'failed' : concerns ? 'flagged' : 'done';
    label = last.reason !== 'completed' ? `stopped: ${REASON[last.reason!]}`
      : concerns ? `${concerns} concern${concerns > 1 ? 's' : ''} → judge` : 'done';
  } else if (last?.status === 'rejected') {
    state = 'rejected';
    label = `sent back ${last.target?.replace('scorer:', '') ?? ''}`;
  } else if (last?.status === 'critique') {
    state = 'flagged';
    label = `flagged ${concerns}`;
  } else if (last?.status === 'passed') {
    state = 'passed';
    label = 'passed';
  } else if (last?.status === 'scored') {
    state = 'scored';
    label = 'scored';
  }
  if (backAfterScore && state !== 'running' && state !== 'failed') state = 'rejected';
  return { state, label, last, scored, backAfterScore };
}

function nodesOf(run: AgentRun) {
  const has = (w: string) => run.events.some((e) => e.worker === w);
  const scorers: Node[] = (run.criteria ?? []).map((c) => ({
    worker: `scorer:${c.id}`, title: c.name, meta: `${c.component} · LLM`,
  }));
  return [
    { title: 'Read', nodes: [{ worker: 'extract', title: 'PDF text', meta: 'code' }] },
    { title: 'Parser', nodes: [{ worker: 'parser', title: 'Parser', meta: 'LLM · CV → profile' }] },
    {
      title: 'Planner',
      nodes: [
        { worker: 'planner', title: 'Planner', meta: 'LLM · criteria, once per job' },
        ...(has('market') ? [{ worker: 'market', title: 'Market reference', meta: 'LLM · once per job' }] : []),
      ],
    },
    { title: 'Scorers (parallel)', nodes: scorers },
    { title: 'Verifier', nodes: [{ worker: 'verifier', title: 'Verifier', meta: 'code · quotes really in the CV?' }] },
    {
      title: 'Review panel (reflection, parallel)',
      nodes: [
        { worker: 'critic:hiring_manager', title: 'Hiring manager', meta: 'LLM · fits the role?' },
        { worker: 'critic:tech_lead', title: 'Tech lead', meta: 'LLM · evidence deep enough?' },
        { worker: 'critic:fairness', title: 'Fair-hiring reviewer', meta: 'LLM · only job-related?' },
      ],
    },
    { title: 'Judge', nodes: [{ worker: 'judge', title: 'Judge', meta: 'LLM · weighs evidence and critiques' }] },
  ];
}

const SIDE: Node[] = [
  { worker: 'summary', title: 'Summary', meta: 'LLM' },
  { worker: 'skills', title: 'Skill matching', meta: 'LLM' },
];

function describe(e: AgentEvent, run: AgentRun) {
  const name = (w?: string) => {
    if (w?.startsWith('critic:')) return w.slice(7).replace('_', ' ');
    if (!w?.startsWith('scorer:')) return w ?? '';
    const c = run.criteria?.find((x) => `scorer:${x.id}` === w);
    return `scorer "${c?.name ?? w.slice(7)}"`;
  };
  switch (e.status) {
    case 'running': return `${name(e.worker)} started${e.retry ? ` (retry ${e.retry})` : ''}`;
    case 'scored': return `${name(e.worker)} gave ${e.score}/5${e.detail ? ` — “${e.detail}”` : ''}`;
    case 'passed': return `${name(e.worker)} passed${e.detail ? `: ${e.detail}` : ''}`;
    case 'rejected': return `${name(e.worker)} sent ${name(e.target)} back: ${e.detail ?? ''}`;
    case 'critique': return `${name(e.worker)} questions ${name(e.target)}: ${e.detail ?? ''}`;
    case 'stopped': return `${name(e.worker)} stopped: ${REASON[e.reason!] ?? e.reason}${e.detail ? ` (${e.detail})` : ''}`;
  }
}

/** Polls the CV status every second while the run is live; stops once it is done. */
function useLiveRun(cvId: string) {
  const queryClient = useQueryClient();
  const live = (d?: CvStatusResponse) =>
    !d || d.agentRun?.status === 'running' || (!d.agentRun && (d.status === 'UPLOADED' || d.status === 'TEXT_EXTRACTED'));
  const { data } = useCVStatus(cvId, { refetchInterval: (q) => (live(q.state.data) ? 1000 : false) });
  const run = data?.agentRun ?? null;

  // Ticks the "working… 2.4s" timers between polls.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (run?.status !== 'running') return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [run?.status]);

  // When a run finishes, the candidate's score changed: refresh the lists that show it.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (run?.status === 'running') wasRunning.current = true;
    if (run?.status === 'done' && wasRunning.current) {
      wasRunning.current = false;
      queryClient.invalidateQueries({ queryKey: queryKeys.candidates.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.jobs.all });
    }
  }, [run?.status, queryClient]);

  const nowT = run ? (run.status === 'done' ? (run.events.at(-1)?.t ?? 0) : (now - Date.parse(run.startedAt)) / 1000) : 0;
  return { data, run, nowT };
}

function Final({ run }: { run: AgentRun }) {
  if (run.status !== 'done' || !run.final) return <p className="text-sm text-zinc-500">Result: waiting for the judge…</p>;
  const ok = run.final.reason === 'completed';
  return (
    <p className={`text-sm ${ok ? 'text-emerald-400' : 'text-red-400'}`}>
      {ok
        ? `Multi-agent score: ${run.final.score}/100`
        : `Multi-agent run stopped: ${REASON[run.final.reason]}. The score shown comes from skill matching only.`}
    </p>
  );
}

/** Live view of one CV's multi-agent run: who is working, who sent what back, who stopped and why. */
export function AgentPipeline({ cvId, compact = false }: { cvId: string; compact?: boolean }) {
  const { data, run, nowT } = useLiveRun(cvId);
  const logRef = useRef<HTMLOListElement>(null);
  const count = run?.events.length ?? 0;
  useEffect(() => {
    if (run?.status === 'running' && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [count, run?.status]);

  if (!run) {
    if (!data) return compact ? null : <p className="text-sm text-zinc-500">Loading the AI run…</p>;
    if (data.status !== 'UPLOADED' && data.status !== 'TEXT_EXTRACTED') {
      return compact ? null : (
        <p className="text-sm text-zinc-500">This CV was scored before live multi-agent runs were recorded.</p>
      );
    }
    return <p className="text-sm text-zinc-500">Queued: the AI starts in a moment…</p>;
  }

  const columns = nodesOf(run);
  const latest = run.events.at(-1);

  if (compact) {
    return (
      <div className="space-y-1.5" aria-live="polite">
        <div className="flex flex-wrap gap-1">
          {columns.flatMap((c) => c.nodes).map((n) => {
            const s = stateOf(run, n.worker, nowT);
            return (
              <span key={n.worker} title={`${n.title}: ${s.label}`}
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] text-zinc-300 ${STYLE[s.state]}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${DOT[s.state]}`} />
                {n.title}
                {s.scored?.score != null && <span className="text-zinc-400">{s.scored.score}/5</span>}
              </span>
            );
          })}
        </div>
        {latest && run.status === 'running' && <p className="text-xs text-zinc-400 truncate">{describe(latest, run)}</p>}
        <Final run={run} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top to bottom, one row per stage: fits the narrow side panel as well as a wide page. */}
      <div className="space-y-2">
        {columns.map((col, i) => (
          <div key={col.title} className="grid grid-cols-[84px_1fr] gap-3">
            <p className="pt-2.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
              {i > 0 && <span aria-hidden className="mr-1 text-zinc-700">↓</span>}
              {col.title}
            </p>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2">
            {col.nodes.length === 0 && <p className="pt-2.5 text-xs text-zinc-600">waiting for the planner…</p>}
            {col.nodes.map((n) => {
              const s = stateOf(run, n.worker, nowT);
              return (
                <div key={n.worker} className={`rounded-lg border p-2.5 transition-colors ${STYLE[s.state]}`}>
                  <p className="text-sm font-medium text-white break-words">{n.title}</p>
                  <p className="text-[11px] text-zinc-500">{n.meta}</p>
                  <p className={`mt-1 text-xs font-semibold ${TEXT[s.state]}`}>{s.label}</p>
                  {s.scored?.score != null && (
                    <p className="mt-1 text-xs text-zinc-400">
                      {s.scored.score}/5{s.scored.detail ? ` · “${s.scored.detail}”` : ''}
                    </p>
                  )}
                  {s.backAfterScore && (
                    <p className="mt-1 text-xs text-amber-300/90">
                      ↺ sent back by {s.backAfterScore.worker}: {s.backAfterScore.detail}
                    </p>
                  )}
                  {s.last?.status === 'stopped' && s.last.reason !== 'completed' && s.last.detail && (
                    <p className="mt-1 text-xs text-red-300/90 break-words">{s.last.detail}</p>
                  )}
                </div>
              );
            })}
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
        <span>Alongside:</span>
        {SIDE.map((n) => {
          const s = stateOf(run, n.worker, nowT);
          return (
            <span key={n.worker} className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 ${STYLE[s.state]}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${DOT[s.state]}`} />
              {n.title}: {s.label}
            </span>
          );
        })}
      </div>

      <Final run={run} />

      <ol ref={logRef} className="max-h-56 overflow-y-auto space-y-1 border-t border-zinc-800 pt-3 text-xs" aria-live="polite">
        {run.events.map((e, i) => (
          <li key={i} className="grid grid-cols-[48px_1fr] gap-2">
            <span className="tabular-nums text-zinc-600">{e.t.toFixed(1)}s</span>
            <span className={e.status === 'stopped' && e.reason !== 'completed' ? 'text-red-300' : e.status === 'rejected' ? 'text-amber-300' : e.status === 'critique' ? 'text-violet-300' : 'text-zinc-300'}>
              {describe(e, run)}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
