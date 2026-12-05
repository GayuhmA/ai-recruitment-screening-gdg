import { SchemaType, type Schema } from '@google/generative-ai';
import { geminiAsk } from './agents.js';

/** What the recruiter sees while writing a listing: skills to add, a description draft, typical requirements. */
export type JobSuggestion = {
  summary: string;
  skills: Array<{ name: string; reason: string; priority: 'core' | 'nice' }>;
  description: string;
  qualifications: string[];
  typicalExperience: string;
};

const PROMPT = `You help a recruiter write a job listing. From what current public job listings for this role
typically ask (JobStreet, LinkedIn Jobs, Glints, Kalibrr and company career pages in the given location), return:
- summary: one or two sentences on what the market asks for this role.
- skills: 6-12 skills worth listing that are NOT already in the recruiter's list. For each: name (short, as written in
  listings), reason (a few words), priority ("core" if most listings require it, else "nice").
- description: if the draft is empty, a complete description (role summary, responsibilities, requirements) as plain
  text, at most 1200 characters: short section headings on their own line, and each bullet on its own line starting
  with "- " (use real line breaks). If there is a draft, an improved version of it that keeps every
  fact it states. Never invent company facts (name, salary, benefits, location details).
- qualifications: up to 6 typical requirements (education, certifications, experience).
- typicalExperience: e.g. "1-3 years".
Write in the language of the recruiter's draft, or of the job title when there is no draft.`;

const schema: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    summary: { type: SchemaType.STRING },
    skills: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          name: { type: SchemaType.STRING },
          reason: { type: SchemaType.STRING },
          priority: { type: SchemaType.STRING, format: 'enum', enum: ['core', 'nice'] },
        },
        required: ['name', 'reason', 'priority'],
      },
    },
    description: { type: SchemaType.STRING },
    qualifications: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
    typicalExperience: { type: SchemaType.STRING },
  },
  required: ['summary', 'skills', 'description', 'qualifications', 'typicalExperience'],
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const key = (s: string) => s.trim().toLowerCase();

/** Keeps only well-formed fields, drops skills the recruiter already has or that repeat, core skills first. */
export function cleanSuggestion(raw: any, existing: string[]): JobSuggestion {
  const seen = new Set(existing.map(key));
  const skills = (Array.isArray(raw?.skills) ? raw.skills : [])
    .map((s: any) => ({ name: str(s?.name, 60), reason: str(s?.reason, 120), priority: s?.priority === 'core' ? 'core' : 'nice' } as const))
    .filter((s: { name: string }) => s.name && !seen.has(key(s.name)) && seen.add(key(s.name)))
    .sort((a: { priority: string }, b: { priority: string }) => Number(b.priority === 'core') - Number(a.priority === 'core'))
    .slice(0, 12);
  return {
    summary: str(raw?.summary, 600),
    skills,
    description: str(raw?.description, 4000),
    qualifications: (Array.isArray(raw?.qualifications) ? raw.qualifications : [])
      .filter((q: unknown): q is string => typeof q === 'string' && q.trim() !== '')
      .map((q: string) => q.trim().slice(0, 200))
      .slice(0, 6),
    typicalExperience: str(raw?.typicalExperience, 80),
  };
}

export async function suggestJob(input: {
  title: string;
  description?: string;
  location?: string;
  requiredSkills?: string[];
}): Promise<JobSuggestion> {
  const existing = input.requiredSkills ?? [];
  const user = [
    `JOB TITLE\n${input.title}`,
    `LOCATION\n${input.location || 'Indonesia'}`,
    `SKILLS ALREADY LISTED\n${existing.join(', ') || '(none)'}`,
    `DESCRIPTION DRAFT\n"""\n${(input.description ?? '').slice(0, 6000)}\n"""`,
  ].join('\n\n');
  // geminiAsk retries when Gemini is busy (429/503), which is common on the free tier.
  const { data } = await geminiAsk<unknown>('suggest', PROMPT, user, schema, 2500);
  return cleanSuggestion(data, existing);
}
