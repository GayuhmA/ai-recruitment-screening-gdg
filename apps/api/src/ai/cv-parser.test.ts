import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.GEMINI_API_KEY ??= 'test'; // the module builds a Gemini client on import; no call is made here
const { candidateIdentity, redactPII } = await import('./cv-parser.js');

const profile = (fullName: string) => ({ personalInfo: { fullName, email: null, phone: null, location: null } }) as never;

test('takes the parsed name and the first email in the raw text', () => {
  const text = 'Jane Doe\nJane.Doe@Example.com | other@example.com';
  assert.deepEqual(candidateIdentity(text, profile('  Jane Doe '), false), { fullName: 'Jane Doe', email: 'jane.doe@example.com' });
});

test('skips the name from a fallback parse and a CV without an email', () => {
  assert.deepEqual(candidateIdentity('no contact here', profile('Guess'), true), {});
  assert.deepEqual(candidateIdentity('no contact here', profile('J'), false), {});
});

test('the email regex still redacts every address, so the LLM never sees one', () => {
  assert.equal(redactPII('a@b.co and c@d.io'), '<EMAIL_HIDDEN> and <EMAIL_HIDDEN>');
});
