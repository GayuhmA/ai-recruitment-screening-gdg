import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ParseError,
  checkEvidence,
  runAgents,
  withFixedCriteria,
  type AgentEvent,
  type Ask,
  type Criterion,
} from './agents.js';

const CV = 'Built REST APIs in Python (FastAPI) for 3 years.\nLed a team of 4 engineers. Cut AWS costs by 30%.';
const JOB = { title: 'Backend Engineer', description: 'Python backend role', requiredSkills: ['python'] };
const CRITERIA: Criterion[] = withFixedCriteria([
  { id: 'python', name: 'Python', component: 'skills', weight: 1, evidenceHint: 'Python work' },
  { id: 'backend_exp', name: 'Backend experience', component: 'experience', weight: 1, evidenceHint: 'APIs' },
]);
const QUOTE: Record<string, string> = {
  python: 'Built REST APIs in Python (FastAPI)',
  backend_exp: 'for 3 years',
  cv_quality: 'Cut AWS costs by 30%',
  market_fit: 'Led a team of 4 engineers',
};

type Reply = (attempt: number) => { score: number; evidence: string[]; reasoning: string };
const good = (score: number) => (id: string): Reply => () => ({ score, evidence: [QUOTE[id]], reasoning: `r ${id}` });

/** Fake LLM: scorers answer by criterion id and attempt; the judge by call number; critics by role. */
function fake(scores: Record<string, Reply>, judge: (n: number) => object = () => ({ accept: true, rejections: [], summary: 'fit', insights: ['i1'] }),
  opts: { tokens?: number; fail?: Record<string, Error>; critic?: (role: string) => object } = {}) {
  const attempts: Record<string, number> = {};
  let judged = 0;
  const calls: string[] = [];
  const prompts: Record<string, string[]> = {};
  const ask: Ask = async <T,>(worker: string, _system: string, user: string) => {
    calls.push(worker);
    (prompts[worker] ??= []).push(user);
    if (opts.fail?.[worker]) throw opts.fail[worker];
    if (worker === 'judge') return { data: judge(++judged) as T, tokens: opts.tokens ?? 10 };
    if (worker.startsWith('critic:')) {
      const data = opts.critic?.(worker.slice('critic:'.length)) ?? { issues: [], note: 'fine' };
      return { data: data as T, tokens: opts.tokens ?? 10 };
    }
    const id = worker.slice('scorer:'.length);
    attempts[id] = (attempts[id] ?? 0) + 1;
    return { data: scores[id](attempts[id]) as T, tokens: opts.tokens ?? 10 };
  };
  return { ask, calls, prompts };
}

const all = (score: number) => Object.fromEntries(CRITERIA.map((c) => [c.id, good(score)(c.id)]));

async function run(ask: Ask, extra: Partial<Parameters<typeof runAgents>[0]> = {}) {
  const events: AgentEvent[] = [];
  let t = 0;
  const out = await runAgents({
    cv: CV, job: JOB, criteria: CRITERIA, market: null, ask,
    emit: (e) => events.push({ t: t++, ...e }), ...extra,
  });
  return { ...out, events };
}

const stops = (events: AgentEvent[]) =>
  Object.fromEntries(events.filter((e) => e.status === 'stopped').map((e) => [e.worker, e.reason]));

test('fixed criteria cover CV quality and market fit', () => {
  assert.deepEqual(CRITERIA.map((c) => c.component), ['skills', 'experience', 'cvQuality', 'marketFit']);
});

test('completed: one stop per worker, component scores on a 0-100 scale, judge text kept', async () => {
  const { ask } = fake({ ...all(4), cv_quality: good(3)('cv_quality') });
  const { reason, assessment, events } = await run(ask);
  assert.equal(reason, 'completed');
  assert.deepEqual(stops(events), {
    'scorer:python': 'completed', 'scorer:backend_exp': 'completed', 'scorer:cv_quality': 'completed',
    'scorer:market_fit': 'completed', verifier: 'completed', judge: 'completed',
    'critic:hiring_manager': 'completed', 'critic:tech_lead': 'completed', 'critic:fairness': 'completed',
  });
  assert.equal(events.filter((e) => e.status === 'stopped').length, 9);
  assert.equal(assessment!.components.skills.score, 75); // 4 of 5 → (4-1)/4
  assert.equal(assessment!.components.cvQuality.score, 50);
  assert.deepEqual(assessment!.components.skills.evidence, [QUOTE.python]);
  assert.equal(assessment!.summary, 'fit');
  assert.deepEqual(assessment!.criteria.map((c) => c.score), [4, 4, 3, 4]);
  // live view: every scorer is shown running before it scores
  for (const c of CRITERIA) {
    const mine = events.filter((e) => e.worker === `scorer:${c.id}`).map((e) => e.status);
    assert.deepEqual(mine, ['running', 'scored', 'stopped']);
  }
});

test('verifier sends a made-up quote back, the retry fixes it', async () => {
  const flaky: Reply = (a) => (a === 1 ? { score: 4, evidence: ['Python since 2010'], reasoning: 'r' } : good(4)('python')(a));
  const { ask } = fake({ ...all(4), python: flaky });
  const { reason, events } = await run(ask);
  assert.equal(reason, 'completed');
  const rej = events.find((e) => e.worker === 'verifier' && e.status === 'rejected')!;
  assert.equal(rej.target, 'scorer:python');
  assert.match(rej.detail!, /Python since 2010/);
  assert.ok(events.some((e) => e.worker === 'scorer:python' && e.status === 'running' && e.retry === 1));
});

test('verifier gives up after 2 retries: invalid_evidence, no score', async () => {
  const liar: Reply = () => ({ score: 5, evidence: ['10 years of Rust'], reasoning: 'r' });
  const { ask } = fake({ ...all(4), python: liar });
  const { reason, assessment, events } = await run(ask);
  assert.equal(reason, 'invalid_evidence');
  assert.equal(assessment, null);
  assert.equal(stops(events).verifier, 'invalid_evidence');
  assert.equal(events.filter((e) => e.worker === 'scorer:python' && e.status === 'running').length, 3);
  assert.equal(events.filter((e) => e.status === 'stopped').length, 5); // panel and judge never ran
});

test('a score of 2 or more needs a quote', () => {
  assert.match(checkEvidence({ score: 3, evidence: [] }, CV)!, /needs at least one quote/);
  assert.equal(checkEvidence({ score: 1, evidence: [] }, CV), null);
  assert.equal(checkEvidence({ score: 4, evidence: ['led a TEAM of 4'] }, CV), null); // case and spacing ignored
  assert.equal(checkEvidence({ score: 4, evidence: ['Cut AWS costs by 30 %'] }, CV) !== null, true);
});

test('judge keeps rejecting: judge_rejected after 2 retries', async () => {
  const reject = () => ({ accept: false, rejections: [{ criterionId: 'python', feedback: 'too high' }], summary: '', insights: [] });
  const { ask } = fake(all(4), reject);
  const { reason, events } = await run(ask);
  assert.equal(reason, 'judge_rejected');
  assert.equal(stops(events).judge, 'judge_rejected');
  assert.equal(events.filter((e) => e.worker === 'judge' && e.status === 'rejected').length, 3);
});

test('judge rejection of an unknown criterion is ignored', async () => {
  const odd = (n: number) => n === 1
    ? { accept: false, rejections: [{ criterionId: 'nope', feedback: 'x' }], summary: '', insights: [] }
    : { accept: true, rejections: [], summary: 's', insights: [] };
  const { reason } = await run(fake(all(4), odd).ask);
  assert.equal(reason, 'completed');
});

test('LLM call errors and unparseable output stop the worker with their own reason', async () => {
  const boom = await run(fake(all(4), undefined, { fail: { 'scorer:python': new Error('503') } }).ask);
  assert.equal(boom.reason, 'tool_error');
  assert.equal(stops(boom.events)['scorer:python'], 'tool_error');
  const junk = await run(fake(all(4), undefined, { fail: { judge: new ParseError('bad json') } }).ask);
  assert.equal(junk.reason, 'parse_failed');
});

test('token budget is checked before each call', async () => {
  const { ask, calls } = fake(all(4), undefined, { tokens: 1000 });
  const { reason, events } = await run(ask, { limits: { maxTokens: 2500, maxMs: 60_000, maxRounds: 8 } });
  assert.equal(reason, 'budget_exceeded');
  assert.ok(calls.length < 5);
  assert.ok(events.some((e) => e.status === 'stopped' && e.reason === 'budget_exceeded'));
});

test('time limit stops the next call', async () => {
  let ms = 0;
  const { ask } = fake(all(4));
  const slow: Ask = async (...a) => { ms += 40_000; return ask(...a); };
  const { reason } = await run(slow, { limits: { maxTokens: 1e9, maxMs: 60_000, maxRounds: 8 }, now: () => ms });
  assert.equal(reason, 'timeout');
});

test('round limit: step_limit', async () => {
  const reject = (n: number) => n === 1
    ? { accept: false, rejections: [{ criterionId: 'python', feedback: 'x' }], summary: '', insights: [] }
    : { accept: true, rejections: [], summary: '', insights: [] };
  const { reason, events } = await run(fake(all(4), reject).ask, { limits: { maxTokens: 1e9, maxMs: 1e9, maxRounds: 1 } });
  assert.equal(reason, 'step_limit');
  assert.ok(events.some((e) => e.reason === 'step_limit'));
});

const flagPython = (role: string) =>
  role === 'tech_lead' ? { issues: [{ criterionId: 'python', feedback: 'only a keyword, no project uses it' }, { criterionId: 'nope', feedback: 'x' }], note: 'thin' } : { issues: [], note: 'ok' };

test('review panel: three role critics review once, their concerns reach the judge', async () => {
  const { ask, calls, prompts } = fake(all(4), undefined, { critic: flagPython });
  const { reason, events } = await run(ask);
  assert.equal(reason, 'completed');
  assert.deepEqual(calls.filter((w) => w.startsWith('critic:')).sort(), ['critic:fairness', 'critic:hiring_manager', 'critic:tech_lead']);
  const flags = events.filter((e) => e.status === 'critique');
  assert.deepEqual(flags.map((e) => [e.worker, e.target]), [['critic:tech_lead', 'scorer:python']]); // unknown criterion dropped
  assert.match(prompts.judge[0], /REVIEW PANEL[\s\S]*tech lead[\s\S]*only a keyword/i);
  // the critics see the CV and the scores they review
  assert.match(prompts['critic:fairness'][0], /Led a team of 4 engineers/);
  assert.match(prompts['critic:fairness'][0], /Built REST APIs in Python/);
});

test('a critique alone sends nothing back: the judge decides', async () => {
  const { ask } = fake(all(4), undefined, { critic: flagPython });
  const { events } = await run(ask);
  assert.equal(events.filter((e) => e.status === 'rejected').length, 0);
  assert.equal(events.filter((e) => e.worker === 'scorer:python' && e.status === 'running').length, 1);
});

test('the panel runs once; after a send-back the judge rechecks without it', async () => {
  const odd = (n: number) => n === 1
    ? { accept: false, rejections: [{ criterionId: 'python', feedback: 'adopting the tech lead: too high' }], summary: '', insights: [] }
    : { accept: true, rejections: [], summary: 's', insights: [] };
  const { ask, calls, prompts } = fake(all(4), odd, { critic: flagPython });
  const { reason, events } = await run(ask);
  assert.equal(reason, 'completed');
  assert.equal(calls.filter((w) => w.startsWith('critic:')).length, 3);
  assert.equal(prompts.judge.length, 2);
  assert.doesNotMatch(prompts.judge[1], /REVIEW PANEL/);
  assert.ok(events.some((e) => e.worker === 'scorer:python' && e.status === 'running' && e.retry === 1));
});

test('a failing critic stops the run like any other worker', async () => {
  const { reason, events } = await run(fake(all(4), undefined, { fail: { 'critic:fairness': new Error('503') } }).ask);
  assert.equal(reason, 'tool_error');
  assert.equal(stops(events)['critic:fairness'], 'tool_error');
  assert.equal(stops(events).judge, undefined);
});
