import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanSuggestion } from './job-suggest.js';

const raw = {
  summary: 'Backend roles ask for Python and SQL.',
  skills: [
    { name: 'Python', reason: 'in most listings', priority: 'core' },
    { name: 'python ', reason: 'dup', priority: 'nice' },
    { name: 'Docker', reason: 'deployment', priority: 'nice' },
    { name: 'PostgreSQL', reason: 'common database', priority: 'core' },
    { name: '', reason: 'empty', priority: 'core' },
    { name: 'Kubernetes', reason: 'x', priority: 'weird' },
  ],
  description: '- Build APIs\n- Write tests',
  qualifications: ['S1 Informatika', 42, 'Git'],
  typicalExperience: '1-3 years',
};

test('drops skills the recruiter already listed, duplicates and blanks', () => {
  const s = cleanSuggestion(raw, ['PYTHON']);
  assert.deepEqual(s.skills.map((x) => x.name), ['PostgreSQL', 'Docker', 'Kubernetes']);
});

test('core skills come first; unknown priority counts as nice to have', () => {
  const s = cleanSuggestion(raw, []);
  assert.deepEqual(s.skills.map((x) => [x.name, x.priority]), [
    ['Python', 'core'], ['PostgreSQL', 'core'], ['Docker', 'nice'], ['Kubernetes', 'nice'],
  ]);
});

test('non-string fields are dropped and lengths are capped', () => {
  const s = cleanSuggestion({ ...raw, description: 'x'.repeat(9000), skills: 'nope' }, []);
  assert.deepEqual(s.qualifications, ['S1 Informatika', 'Git']);
  assert.equal(s.description.length, 4000);
  assert.deepEqual(s.skills, []);
});
