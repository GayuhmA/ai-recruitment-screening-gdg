import type { Tool } from '@google/generative-ai';
import { gemini, GEMINI_MODEL } from '../lib/gemini.js';
import { prisma } from '../lib/db.js';

// ===== Market reference: what current job listings ask for this role =====

export type MarketInsight = {
  summary: string;
  typicalQualifications: string[];
  commonSkills: string[];
  typicalExperience: string;
  sources: Array<{ title: string; url: string }>;
  searchQueries: string[]; // shown as Google Search links, as the grounding terms ask
  grounded: boolean; // false = Google Search was unavailable, so this is the model's own knowledge
  generatedAt: string;
};

const MARKET_PROMPT = `You are a recruitment market analyst. {source}

Role: {title}
Location: {location}
The recruiter's own description (for context only): """{description}"""

Summarise what the market asks for this role. Reply with ONLY a JSON object, no markdown:
{"summary": "2-3 sentences", "typicalQualifications": ["education, certifications, experience requirements, max 8"],
 "commonSkills": ["skills most listings ask for, max 12"], "typicalExperience": "e.g. 2-4 years"}
Write in the same language as the recruiter's description.`;

const GROUNDED_SOURCE = `Use Google Search to look at CURRENT public job listings for the role below,
preferring JobStreet, LinkedIn Jobs, Glints, Kalibrr and company career pages in the given location.`;
const KNOWLEDGE_SOURCE = `From what you know of typical public job listings for the role below (JobStreet, LinkedIn Jobs,
Glints, Kalibrr and company career pages in the given location), describe what they usually ask for.`;

/**
 * Market reference from Gemini with Google Search. Search grounding needs billing on the Gemini API project
 * (free keys get 429), so on failure it retries once without search and marks the result grounded: false.
 * Throws when both fail; callers treat it as optional.
 */
export async function generateMarketInsight(job: {
  title: string;
  description: string;
  location?: string | null;
}): Promise<MarketInsight> {
  const fill = (source: string) =>
    MARKET_PROMPT.replace('{source}', source)
      .replace('{title}', job.title)
      .replace('{location}', job.location || 'Indonesia')
      .replace('{description}', job.description.slice(0, 1500));
  const generationConfig = { temperature: 0.2, maxOutputTokens: 1500 };

  let grounded = true;
  let result;
  try {
    result = await gemini
      .getGenerativeModel({
        model: GEMINI_MODEL,
        // The SDK only types the Gemini 1.5 googleSearchRetrieval tool; current models take google_search.
        tools: [{ googleSearch: {} } as unknown as Tool],
        generationConfig,
      })
      .generateContent(fill(GROUNDED_SOURCE));
  } catch (err) {
    console.warn('Google Search grounding unavailable, using model knowledge:', err instanceof Error ? err.message.slice(0, 120) : err);
    grounded = false;
    result = await gemini
      .getGenerativeModel({ model: GEMINI_MODEL, generationConfig })
      .generateContent(fill(KNOWLEDGE_SOURCE));
  }
  const text = result.response.text();
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  const parsed = JSON.parse(json);

  const meta = result.response.candidates?.[0]?.groundingMetadata as
    | { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>; webSearchQueries?: string[] }
    | undefined;
  const seen = new Set<string>();
  const sources = (meta?.groundingChunks ?? [])
    .map((c) => ({ title: String(c.web?.title ?? ''), url: String(c.web?.uri ?? '') }))
    .filter((s) => s.url.startsWith('https://') && !seen.has(s.title) && seen.add(s.title))
    .slice(0, 8);

  const strings = (v: unknown, max: number) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : [];
  return {
    summary: String(parsed.summary ?? ''),
    typicalQualifications: strings(parsed.typicalQualifications, 8),
    commonSkills: strings(parsed.commonSkills, 12),
    typicalExperience: String(parsed.typicalExperience ?? ''),
    sources,
    searchQueries: (meta?.webSearchQueries ?? []).slice(0, 5),
    grounded,
    generatedAt: new Date().toISOString(),
  };
}

/** Generates and stores a job's market reference; returns null (and logs) on failure. */
export async function refreshMarketInsight(jobId: string): Promise<MarketInsight | null> {
  try {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: { title: true, description: true, location: true },
    });
    if (!job) return null;
    const insight = await generateMarketInsight(job);
    await prisma.job.update({ where: { id: jobId }, data: { marketInsight: insight } });
    return insight;
  } catch (err) {
    console.warn(`Market insight failed for job ${jobId}:`, err instanceof Error ? err.message : err);
    return null;
  }
}
