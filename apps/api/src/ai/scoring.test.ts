import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWeights, weightedScore, keepVerbatimQuotes, DEFAULT_WEIGHTS } from './scoring.js';

const components = {
  skills: { score: 20, rationale: '', evidence: [] },
  experience: { score: 90, rationale: '', evidence: [] },
  cvQuality: { score: 80, rationale: '', evidence: [] },
  marketFit: { score: 70, rationale: '', evidence: [] },
};

test('missing or invalid weights fall back to the defaults', () => {
  assert.deepEqual(resolveWeights(null), DEFAULT_WEIGHTS);
  assert.deepEqual(resolveWeights({ skills: 0, experience: 0, cvQuality: 0, marketFit: 0 }), DEFAULT_WEIGHTS);
  assert.deepEqual(resolveWeights({ skills: 'x' }), DEFAULT_WEIGHTS);
});

test('weights need not sum to 100: they are normalised', () => {
  // 1:1:0:0 → mean of skills and experience
  assert.equal(weightedScore(components, { skills: 1, experience: 1, cvQuality: 0, marketFit: 0 }), 55);
  // default 35/30/20/15 → 0.35*20 + 0.30*90 + 0.20*80 + 0.15*70 = 60.5 → 61
  assert.equal(weightedScore(components, DEFAULT_WEIGHTS), 61);
});

test('component scores are clamped to 0-100', () => {
  const wild = { ...components, skills: { score: 250, rationale: '', evidence: [] } };
  assert.equal(weightedScore(wild, { skills: 1, experience: 0, cvQuality: 0, marketFit: 0 }), 100);
});

test('only quotes that appear in the CV survive, whitespace and case ignored', () => {
  const cv = 'Led a team of 5 engineers.\nCut  AWS costs by 30% in 2023.';
  assert.deepEqual(
    keepVerbatimQuotes(['cut aws costs by 30%', 'Built the moon', 'Led a team of 5 engineers.'], cv),
    ['cut aws costs by 30%', 'Led a team of 5 engineers.'],
  );
});
