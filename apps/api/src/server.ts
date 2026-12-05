import 'dotenv/config';
import './worker.js';
import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import cors from '@fastify/cors';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { refreshMarketInsight } from './ai/holistic.js';
import { refreshCriteria } from './ai/agents.js';
import { suggestJob } from './ai/job-suggest.js';
import { COMPONENTS, resolveWeights, weightedScore, type Breakdown } from './ai/scoring.js';
import {
  hashPassword,
  verifyPassword,
  dummyPasswordHash,
} from './lib/password.js';

// Early logging for debugging Railway deployment
console.log('=== SERVER STARTING ===');
console.log('NODE_ENV:', process.env.NODE_ENV);
console.log('PORT:', process.env.PORT);

import { prisma } from './lib/db.js';
console.log('Prisma client imported');

import {
  putCvObject,
  getPresignedDownloadUrl,
  deleteCvObjects,
} from './lib/s3.js';
console.log('S3 module imported');

import { cvQueue } from './lib/bullmq.js';
console.log('BullMQ module imported');

import {
  assertAuthConfig,
  signAccessToken,
  verifyAccessToken,
  verifyGoogleIdToken,
  randomPassword,
} from './lib/auth.js';

assertAuthConfig();

// trustProxy: 1 trusts only the address added by Render's own proxy (the rightmost X-Forwarded-For entry).
// `true` would take the leftmost entry, which the client writes itself and could change per request
// to slip past every per-IP rate limit.
const app = Fastify({ logger: true, trustProxy: 1 });

// Production accepts only the web app's origin(s): FRONTEND_URL, comma-separated.
const corsOrigins =
  process.env.NODE_ENV === 'production'
    ? (process.env.FRONTEND_URL ?? '')
        .split(',')
        .map((o) => o.trim().replace(/\/$/, ''))
        .filter(Boolean)
    : [
        'http://localhost:3000',
        'http://localhost:3003',
        'http://127.0.0.1:3000',
        'http://127.0.0.1:3003',
      ];

await app.register(cors, {
  origin: corsOrigins,
  credentials: false, // auth is a Bearer header, never a cookie
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
});

app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Cache-Control', 'no-store');
  reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  return payload;
});

// One place turns errors into responses: bad input is a 400, and internals never reach the client.
app.setErrorHandler((error: any, req, reply) => {
  if (error instanceof z.ZodError) {
    return reply.code(400).send({
      statusCode: 400,
      error: 'Bad Request',
      message: error.issues[0]?.message ?? 'Invalid request',
    });
  }
  const status =
    typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode
      : 500;
  if (status === 500) req.log.error(error);
  return reply.code(status).send({
    statusCode: status,
    error: status === 500 ? 'Internal Server Error' : 'Request Error',
    message: status === 500 ? 'Something went wrong' : error.message,
  });
});

// Rate limiting for smoother experience and resource protection
await app.register(rateLimit, {
  max: 100, // Max requests per timeWindow
  timeWindow: '1 minute', // Time window for rate limiting
  cache: 10000, // Cache size for storing request counts
  skipOnError: true, // Continue serving on rate limit errors
  keyGenerator: (req) => req.ip, // Rate limit by client IP (see trustProxy)
  errorResponseBuilder: (req, context) => ({
    statusCode: 429,
    error: 'Too Many Requests',
    message: `Rate limit exceeded. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`,
    retryAfter: context.ttl,
  }),
});

await app.register(multipart, {
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 10 }, // one CV, 10MB
});

const PDF_MAGIC = Buffer.from('%PDF-');
const isPdf = (buf: Buffer) =>
  buf.length > PDF_MAGIC.length && buf.subarray(0, 5).equals(PDF_MAGIC);

/** Deletes CV files after their rows are gone; a storage failure is logged, not shown as a failed delete. */
async function removeCvFiles(keys: string[], log: FastifyRequest['log']) {
  if (keys.length === 0) return;
  try {
    await deleteCvObjects(keys);
  } catch (err) {
    log.error({ err, count: keys.length }, 'CV files left in storage after delete');
  }
}

/** Deletes applications with their CVs, AI outputs and match rows; returns the CV storage keys. */
async function deleteApplicationsCascade(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  applicationIds: string[],
): Promise<string[]> {
  if (applicationIds.length === 0) return [];
  const apps = await tx.application.findMany({
    where: { id: { in: applicationIds } },
    select: { jobId: true, candidateProfileId: true },
  });
  const cvs = await tx.cvDocument.findMany({
    where: { applicationId: { in: applicationIds } },
    select: { id: true, storageKey: true },
  });
  const cvIds = cvs.map((cv) => cv.id);
  await tx.aiOutput.deleteMany({ where: { cvDocumentId: { in: cvIds } } });
  await tx.cvDocument.deleteMany({ where: { id: { in: cvIds } } });
  await tx.jobCandidateMatch.deleteMany({
    where: {
      OR: apps.map((a) => ({ jobId: a.jobId, candidateProfileId: a.candidateProfileId })),
    },
  });
  await tx.application.deleteMany({ where: { id: { in: applicationIds } } });
  return cvs.map((cv) => cv.storageKey);
}

app.get('/health', async () => ({ ok: true }));
// The keep-awake schedule (Upstash QStash, every 10 min) sends POST; Render's free plan sleeps after 15 idle minutes.
app.post('/health', async () => ({ ok: true }));

// Auth middleware type definition
interface AuthUser {
  id: string;
  organizationId: string;
  role: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser;
  }
}

// Authentication middleware
const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return reply.code(401).send({ message: 'Unauthorized: Missing token' });
    }

    const userId = verifyAccessToken(authHeader.slice('Bearer '.length).trim());
    if (!userId) {
      return reply.code(401).send({ message: 'Unauthorized: Invalid token' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, organizationId: true, role: true },
    });

    if (!user) {
      return reply.code(401).send({ message: 'Unauthorized: User not found' });
    }

    req.user = user;
  } catch (error) {
    req.log.error(error);
    return reply
      .code(401)
      .send({ message: 'Unauthorized: Token processing failed' });
  }
};

// ========== AUTH ENDPOINTS ==========

const generateToken = signAccessToken;

// Per-account lockout, independent of IP: 5 failed logins lock that email for 15 minutes.
// shortcut: in-memory, so it resets on restart and is per instance; move to Redis if the API runs >1 instance.
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginFailures = new Map<string, { count: number; firstAt: number }>();
function loginLocked(email: string): boolean {
  const f = loginFailures.get(email);
  if (!f) return false;
  if (Date.now() - f.firstAt > LOGIN_LOCK_MS) {
    loginFailures.delete(email);
    return false;
  }
  return f.count >= LOGIN_MAX_FAILURES;
}
function recordLoginFailure(email: string): void {
  const f = loginFailures.get(email);
  if (!f || Date.now() - f.firstAt > LOGIN_LOCK_MS) {
    if (loginFailures.size > 50_000) loginFailures.clear(); // bound memory under a spraying attack
    loginFailures.set(email, { count: 1, firstAt: Date.now() });
  } else {
    f.count++;
  }
}

const emailField = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .email('Invalid email address');

app.post(
  '/auth/register',
  {
    config: {
      rateLimit: {
        max: 5, // 5 registrations per minute
        timeWindow: '1 minute',
      },
    },
  },
  async (req, reply) => {
    const body = z
      .object({
        fullName: z.string().trim().min(1, 'Full name is required').max(100),
        email: emailField,
        password: z
          .string()
          .min(8, 'Password must be at least 8 characters')
          .max(256, 'Password must be at most 256 characters'),
      })
      .parse(req.body);

    try {
      // Check if user already exists
      const existingUser = await prisma.user.findUnique({
        where: { email: body.email },
      });

      if (existingUser) {
        return reply.code(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Email already registered',
        });
      }

      const hashedPassword = await hashPassword(body.password);

      // Organization and user together, so a failure never leaves an orphan organization.
      const user = await prisma.$transaction(async (tx) => {
        const organization = await tx.organization.create({
          data: { name: `${body.fullName}'s Organization` },
        });
        return tx.user.create({
          data: {
            fullName: body.fullName,
            email: body.email,
            passwordHash: hashedPassword,
            organizationId: organization.id,
          },
          select: {
            id: true,
            fullName: true,
            email: true,
            createdAt: true,
          },
        });
      });

      const accessToken = generateToken(user.id);

      return {
        accessToken,
        user,
      };
    } catch (error) {
      req.log.error(error);
      return reply.code(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Failed to create user',
      });
    }
  },
);

app.post(
  '/auth/login',
  {
    config: {
      rateLimit: {
        max: 10, // 10 login attempts per minute
        timeWindow: '1 minute',
      },
    },
  },
  async (req, reply) => {
    const body = z
      .object({
        email: emailField,
        password: z.string().min(1, 'Password is required').max(1024),
      })
      .parse(req.body);

    try {
      // Find user
      const user = await prisma.user.findUnique({
        where: { email: body.email },
        select: {
          id: true,
          fullName: true,
          email: true,
          passwordHash: true,
          role: true,
          organizationId: true,
          createdAt: true,
        },
      });

      if (loginLocked(body.email)) {
        return reply.code(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'Too many failed logins for this account. Try again in 15 minutes.',
        });
      }

      const { ok: isPasswordValid, needsRehash } = await verifyPassword(
        body.password,
        user?.passwordHash ?? (await dummyPasswordHash()),
      );

      if (!user || !isPasswordValid) {
        recordLoginFailure(body.email);
        return reply.code(401).send({
          statusCode: 401,
          error: 'Unauthorized',
          message: 'Invalid email or password',
        });
      }

      if (needsRehash) {
        // Old bcrypt hash: upgrade to argon2 now that the plain password is known; a failure only delays it.
        hashPassword(body.password)
          .then((passwordHash) =>
            prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
          )
          .catch((err) => req.log.error(err, 'password rehash failed'));
      }

      // Generate token
      const accessToken = generateToken(user.id);

      // Remove password from response
      const { passwordHash: _, ...userWithoutPassword } = user;

      return {
        accessToken,
        user: userWithoutPassword,
      };
    } catch (error) {
      req.log.error(error);
      return reply.code(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Failed to login',
      });
    }
  },
);

// Google OAuth login/register endpoint
app.post(
  '/auth/google',
  {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
  },
  async (req, reply) => {
    // The email comes from a Google-signed ID token, never from the request body.
    const body = z
      .object({ idToken: z.string().min(1).max(4096) })
      .parse(req.body);

    if (!process.env.GOOGLE_CLIENT_ID) {
      return reply.code(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Google sign-in is not configured',
      });
    }

    let google: Awaited<ReturnType<typeof verifyGoogleIdToken>>;
    try {
      google = await verifyGoogleIdToken(body.idToken);
    } catch (error) {
      req.log.error(error);
      google = null;
    }
    if (!google) {
      return reply.code(401).send({
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Invalid Google sign-in',
      });
    }

    try {
      // Find or create user with Google account
      let user = await prisma.user.findUnique({
        where: { email: google.email },
        select: {
          id: true,
          fullName: true,
          email: true,
          role: true,
          organizationId: true,
          createdAt: true,
        },
      });

      // If user doesn't exist, create new user
      if (!user) {
        const { email, name } = google;
        // Unguessable password: this account signs in with Google only.
        const hashedPassword = await hashPassword(randomPassword());

        user = await prisma.$transaction(async (tx) => {
          const organization = await tx.organization.create({
            data: { name: `${name.slice(0, 100)}'s Organization` },
          });
          return tx.user.create({
            data: {
              fullName: name.slice(0, 100),
              email,
              passwordHash: hashedPassword,
              organizationId: organization.id,
              role: 'recruiter',
            },
            select: {
              id: true,
              fullName: true,
              email: true,
              role: true,
              organizationId: true,
              createdAt: true,
            },
          });
        });
      }

      // Generate token
      const accessToken = generateToken(user.id);

      return {
        accessToken,
        user,
      };
    } catch (error) {
      req.log.error(error);
      return reply.code(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Failed to authenticate with Google',
      });
    }
  },
);

// ========== USER ENDPOINTS ==========

app.get('/users/me', { preHandler: requireAuth }, async (req, reply) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        organizationId: true,
        createdAt: true,
      },
    });

    if (!user) return reply.code(404).send({ message: 'User not found' });

    return user;
  } catch (error) {
    req.log.error(error);
    return reply.code(500).send({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'Failed to fetch user',
    });
  }
});

// ========== JOBS CRUD ==========

app.get('/jobs', { preHandler: requireAuth }, async (req) => {
  const query = z
    .object({
      limit: z.coerce.number().min(1).max(100).default(20),
      cursor: z.string().optional(),
      q: z.string().optional(),
    })
    .parse(req.query);

  const where: any = { organizationId: req.user.organizationId };
  if (query.q) {
    where.OR = [
      { title: { contains: query.q, mode: 'insensitive' } },
      { description: { contains: query.q, mode: 'insensitive' } },
    ];
  }

  type JobQuery = Parameters<typeof prisma.job.findMany>[0];
  const queryOptions: JobQuery = {
    where,
    take: query.limit + 1,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      title: true,
      description: true,
      department: true,
      location: true,
      employmentType: true,
      status: true,
      requirements: true,
      createdAt: true,
      updatedAt: true,
      _count: {
        select: {
          applications: true,
        },
      },
    },
  };

  if (query.cursor) {
    queryOptions.cursor = { id: query.cursor };
    queryOptions.skip = 1;
  }

  const rows = await prisma.job.findMany(queryOptions);

  // Get hired count for each job
  const jobIds = rows.map((job) => job.id);
  const hiredCounts = await prisma.application.groupBy({
    by: ['jobId'],
    where: {
      jobId: { in: jobIds },
      status: 'HIRED',
    },
    _count: {
      id: true,
    },
  });

  const hiredCountMap = new Map(hiredCounts.map((h) => [h.jobId, h._count.id]));

  // Add hired count and extract required skills to each job
  const jobsWithStats = rows.map((job) => {
    const requirements = job.requirements as any;
    const jobWithCount = job as any;
    return {
      ...job,
      requiredSkills: requirements?.requiredSkills || [],
      _count: {
        ...jobWithCount._count,
        hired: hiredCountMap.get(job.id) || 0,
      },
    };
  });

  const hasMore = jobsWithStats.length > query.limit;
  const data = hasMore ? jobsWithStats.slice(0, query.limit) : jobsWithStats;
  const nextCursor = hasMore ? data[data.length - 1].id : null;

  return { data, nextCursor };
});

app.get('/jobs/:jobId', { preHandler: requireAuth }, async (req, reply) => {
  const params = z.object({ jobId: z.string().uuid() }).parse(req.params);
  const job = await prisma.job.findUnique({
    where: {
      id: params.jobId,
      organizationId: req.user.organizationId, // Ensure ownership
    },
    select: {
      id: true,
      title: true,
      description: true,
      department: true,
      location: true,
      employmentType: true,
      status: true,
      requirements: true,
      scoringWeights: true,
      marketInsight: true,
      createdAt: true,
      updatedAt: true,
      _count: {
        select: {
          applications: true,
        },
      },
    },
  });
  if (!job) return reply.code(404).send({ message: 'Job not found' });

  // Get hired count
  const hiredCount = await prisma.application.count({
    where: {
      jobId: params.jobId,
      status: 'HIRED',
    },
  });

  const requirements = job.requirements as any;
  return {
    ...job,
    requiredSkills: requirements?.requiredSkills || [],
    scoringWeights: resolveWeights(job.scoringWeights),
    _count: {
      ...job._count,
      hired: hiredCount,
    },
  };
});

// AI help while the recruiter writes a listing: skills to add, a description draft, typical requirements.
// Nothing is saved; the recruiter picks what to keep. Rate-limited because each call spends Gemini quota.
app.post('/jobs/suggest', {
  preHandler: requireAuth,
  config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  handler: async (req, reply) => {
    const body = z
      .object({
        title: z.string().trim().min(2).max(200),
        description: z.string().max(8000).optional(),
        location: z.string().max(200).optional(),
        requiredSkills: z.array(z.string().max(100)).max(50).optional(),
      })
      .parse(req.body);
    try {
      return await suggestJob(body);
    } catch (err) {
      req.log.warn({ err: err instanceof Error ? err.message : err }, 'job suggestion failed');
      return reply.code(502).send({ message: 'AI suggestions are unavailable right now, try again later' });
    }
  },
});

// Regenerate the market reference now (the recruiter pressed "refresh", or the background run failed).
app.post('/jobs/:jobId/market-insight', {
  preHandler: requireAuth,
  config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  handler: async (req, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).parse(req.params);
    const job = await prisma.job.findUnique({
      where: { id: params.jobId, organizationId: req.user.organizationId },
      select: { id: true },
    });
    if (!job) return reply.code(404).send({ message: 'Job not found' });
    const insight = await refreshMarketInsight(job.id);
    if (!insight) {
      return reply.code(502).send({ message: 'Market reference is unavailable right now, try again later' });
    }
    return insight;
  },
});

const scoringWeightsField = z
  .object(Object.fromEntries(COMPONENTS.map((c) => [c, z.number().int().min(0).max(100)])) as Record<
    (typeof COMPONENTS)[number],
    z.ZodNumber
  >)
  .refine((w) => COMPONENTS.some((c) => w[c] > 0), 'At least one scoring weight must be above 0');

app.post('/jobs', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 20, // 20 job creations per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req) => {
    const body = z
      .object({
        title: z.string().min(2).max(200),
        description: z.string().min(10).max(20000),
        department: z.string().max(200).optional(),
        location: z.string().max(200).optional(),
        employmentType: z.string().max(50).optional(),
        status: z.enum(['OPEN', 'CLOSED', 'DRAFT']).optional(),
        requirements: z
          .object({
            requiredSkills: z.array(z.string().max(100)).max(100).optional(),
          })
          .optional(),
        scoringWeights: scoringWeightsField.optional(),
      })
      .parse(req.body);

    const requirements = body.requirements
      ? {
          requiredSkills: body.requirements.requiredSkills ?? [],
        }
      : { requiredSkills: [] };

    const job = await prisma.job.create({
      data: {
        organizationId: req.user.organizationId,
        title: body.title,
        description: body.description,
        department: body.department,
        location: body.location,
        employmentType: body.employmentType,
        status: body.status || 'OPEN',
        requirements,
        scoringWeights: body.scoringWeights,
      },
    });
    // Background: a grounded search takes 5-15 s, so job creation does not wait for it.
    void refreshMarketInsight(job.id);
    void refreshCriteria(job.id);
    return job;
  },
});

app.patch('/jobs/:jobId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 30, // 30 updates per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        title: z.string().min(2).max(200).optional(),
        description: z.string().min(10).max(20000).optional(),
        department: z.string().max(200).optional(),
        location: z.string().max(200).optional(),
        employmentType: z.string().max(50).optional(),
        status: z.enum(['OPEN', 'CLOSED', 'DRAFT']).optional(),
        requirements: z
          .object({
            requiredSkills: z.array(z.string().max(100)).max(100).optional(),
          })
          .optional(),
        scoringWeights: scoringWeightsField.optional(),
      })
      .parse(req.body);

    const exists = await prisma.job.findUnique({
      where: {
        id: params.jobId,
        organizationId: req.user.organizationId,
      },
    });
    if (!exists) return reply.code(404).send({ message: 'Job not found' });

    const updateData: any = {};
    if (body.title !== undefined) updateData.title = body.title;
    if (body.description !== undefined)
      updateData.description = body.description;
    if (body.department !== undefined) updateData.department = body.department;
    if (body.location !== undefined) updateData.location = body.location;
    if (body.employmentType !== undefined)
      updateData.employmentType = body.employmentType;
    if (body.status !== undefined) updateData.status = body.status;
    if (body.requirements) {
      updateData.requirements = {
        requiredSkills: body.requirements.requiredSkills ?? [],
      };
    }
    if (body.scoringWeights) updateData.scoringWeights = body.scoringWeights;
    const roleChanged =
      (body.title !== undefined && body.title !== exists.title) ||
      (body.description !== undefined && body.description !== exists.description) ||
      (body.location !== undefined && body.location !== exists.location);
    if (roleChanged) updateData.marketInsight = Prisma.DbNull;
    // The planner reads title, description and required skills: new ones need new criteria.
    const criteriaStale =
      (body.title !== undefined && body.title !== exists.title) ||
      (body.description !== undefined && body.description !== exists.description) ||
      (body.requirements !== undefined &&
        JSON.stringify(body.requirements.requiredSkills ?? []) !==
          JSON.stringify((exists.requirements as { requiredSkills?: unknown } | null)?.requiredSkills ?? []));
    if (criteriaStale) updateData.criteria = Prisma.DbNull;

    const job = await prisma.job.update({
      where: { id: params.jobId },
      data: updateData,
    });

    if (body.scoringWeights) {
      // Re-weight existing results from their stored component scores: no AI call needed.
      const matches = await prisma.jobCandidateMatch.findMany({
        where: { jobId: params.jobId, breakdown: { not: Prisma.DbNull } },
        select: { id: true, breakdown: true },
      });
      await prisma.$transaction(
        matches.map((m) => {
          const b = m.breakdown as unknown as Breakdown;
          return prisma.jobCandidateMatch.update({
            where: { id: m.id },
            data: {
              score: weightedScore(b.components, body.scoringWeights!),
              breakdown: { ...b, weights: body.scoringWeights! },
            },
          });
        }),
      );
    }
    if (roleChanged) void refreshMarketInsight(params.jobId);
    if (criteriaStale) void refreshCriteria(params.jobId);
    return job;
  },
});

app.delete('/jobs/:jobId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 15, // 15 deletions per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).parse(req.params);

    const exists = await prisma.job.findUnique({
      where: {
        id: params.jobId,
        organizationId: req.user.organizationId,
      },
      include: {
        _count: {
          select: {
            applications: true,
          },
        },
      },
    });

    if (!exists) return reply.code(404).send({ message: 'Job not found' });

    try {
      const storageKeys = await prisma.$transaction(async (tx) => {
        const applications = await tx.application.findMany({
          where: { jobId: params.jobId },
          select: {
            id: true,
            candidateProfileId: true,
          },
        });

        const candidateIds = [
          ...new Set(applications.map((a) => a.candidateProfileId)),
        ];

        const keys = await deleteApplicationsCascade(
          tx,
          applications.map((a) => a.id),
        );
        await tx.jobCandidateMatch.deleteMany({
          where: { jobId: params.jobId },
        });

        await tx.job.delete({
          where: { id: params.jobId },
        });

        // Only candidates of this organization who now have no other applications.
        if (candidateIds.length > 0) {
          const orphanWhere = {
            id: { in: candidateIds },
            organizationId: req.user.organizationId,
            applications: { none: {} },
          };
          const orphans = await tx.candidateProfile.findMany({
            where: orphanWhere,
            select: { id: true },
          });
          const orphanIds = orphans.map((c) => c.id);
          // A match row the worker wrote after its application was deleted would block the delete.
          await tx.jobCandidateMatch.deleteMany({
            where: { candidateProfileId: { in: orphanIds } },
          });
          await tx.candidateProfile.deleteMany({
            where: { id: { in: orphanIds } },
          });
        }
        return keys;
      });

      await removeCvFiles(storageKeys, req.log);

      return reply.send({
        message: 'Job, candidates, and all related data deleted successfully',
      });
    } catch (error) {
      req.log.error(error);
      return reply.code(500).send({ message: 'Failed to delete job' });
    }
  },
});

// ========== CANDIDATES CRUD ==========

app.get('/candidates', { preHandler: requireAuth }, async (req) => {
  const query = z
    .object({
      limit: z.coerce.number().min(1).max(100).default(20),
      cursor: z.string().optional(),
      q: z.string().optional(),
    })
    .parse(req.query);

  const where: any = { organizationId: req.user.organizationId };
  if (query.q) {
    where.OR = [
      { fullName: { contains: query.q, mode: 'insensitive' } },
      { email: { contains: query.q, mode: 'insensitive' } },
    ];
  }

  type CandidateQuery = Parameters<typeof prisma.candidateProfile.findMany>[0];
  const queryOptions: CandidateQuery = {
    where,
    take: query.limit + 1,
    orderBy: { createdAt: 'desc' },
    include: {
      applications: {
        include: {
          job: {
            select: { id: true, title: true, department: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 1, // Get most recent application
      },
    },
  };

  if (query.cursor) {
    queryOptions.cursor = { id: query.cursor };
    queryOptions.skip = 1;
  }

  const rows = await prisma.candidateProfile.findMany(queryOptions);

  // Get match scores for candidates
  const candidateIds = rows.map((c) => c.id);
  const matches = await prisma.jobCandidateMatch.findMany({
    where: { candidateProfileId: { in: candidateIds } },
    select: {
      candidateProfileId: true,
      score: true,
      matchedSkills: true,
    },
    orderBy: { updatedAt: 'desc' },
  });

  const matchMap = new Map(matches.map((m) => [m.candidateProfileId, m]));

  // Transform data with match scores and skills
  const transformedRows = rows.map((candidate) => {
    const match = matchMap.get(candidate.id);
    const matchedSkills = (match?.matchedSkills as string[]) || [];
    const candidateWithApps = candidate as any;

    return {
      id: candidate.id,
      name: candidate.fullName,
      email: candidate.email,
      phone: candidate.phone,
      createdAt: candidate.createdAt,
      skills: matchedSkills,
      applications: candidateWithApps.applications.map((app) => ({
        id: app.id,
        status: app.status,
        createdAt: app.createdAt,
        matchScore: match?.score || 0,
        job: app.job,
      })),
    };
  });

  const hasMore = transformedRows.length > query.limit;
  const data = hasMore
    ? transformedRows.slice(0, query.limit)
    : transformedRows;
  const nextCursor = hasMore ? data[data.length - 1].id : null;

  return { data, nextCursor };
});

app.get(
  '/candidates/:candidateId',
  { preHandler: requireAuth },
  async (req, reply) => {
    try {
      const params = z
        .object({ candidateId: z.string().uuid() })
        .parse(req.params);

      const candidate = await prisma.candidateProfile.findUnique({
        where: {
          id: params.candidateId,
          organizationId: req.user.organizationId,
        },
        select: {
          id: true,
          fullName: true,
          email: true,
          phone: true,
          createdAt: true,
        },
      });

      if (!candidate) {
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: 'Candidate not found',
        });
      }

      // Get all applications for this candidate
      const applications = await prisma.application.findMany({
        where: {
          candidateProfileId: params.candidateId,
          job: { organizationId: req.user.organizationId },
        },
        include: {
          job: {
            select: { id: true, title: true, department: true, status: true },
          },
          cvDocuments: {
            select: {
              id: true,
              storageKey: true,
              status: true,
              mimeType: true,
            },
            orderBy: { createdAt: 'desc' },
            take: 1, // Get most recent CV
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      // Get match scores for each application
      const matches = await prisma.jobCandidateMatch.findMany({
        where: { candidateProfileId: params.candidateId },
        select: {
          jobId: true,
          score: true,
          matchedSkills: true,
          missingSkills: true,
          aiExplanation: true,
          breakdown: true,
        },
      });

      const matchMap = new Map(matches.map((m) => [m.jobId, m]));

      const applicationsWithScores = applications.map((app) => {
        const match = matchMap.get(app.jobId);
        const cv = app.cvDocuments?.[0]; // Get first (most recent) CV

        // Map CvStatus to fileStatus & aiStatus
        let fileStatus: 'READY' | 'FAILED' = 'READY';
        let aiStatus: 'PENDING' | 'SUCCESS' | 'FAILED' = 'PENDING';

        if (cv) {
          // File is ready after upload (S3 upload success)
          fileStatus = cv.status === 'FAILED' ? 'FAILED' : 'READY';

          // AI status based on processing stages
          if (cv.status === 'FAILED') {
            aiStatus = 'FAILED';
          } else if (cv.status === 'AI_DONE') {
            aiStatus = 'SUCCESS';
          } else {
            aiStatus = 'PENDING'; // UPLOADED or TEXT_EXTRACTED
          }
        }

        return {
          id: app.id,
          jobId: app.jobId,
          cvId: cv?.id,
          status: app.status,
          createdAt: app.createdAt,
          job: app.job,
          cv: cv
            ? {
                id: cv.id,
                fileStatus,
                aiStatus,
                mimeType: cv.mimeType,
              }
            : null,
          matchScore: match?.score ?? 0,
          matchedSkills: (match?.matchedSkills as string[]) ?? [],
          missingSkills: (match?.missingSkills as string[]) ?? [],
          aiExplanation: match?.aiExplanation ?? null,
          breakdown: match?.breakdown ?? null,
        };
      });

      return {
        id: candidate.id,
        name: candidate.fullName,
        email: candidate.email,
        phone: candidate.phone,
        createdAt: candidate.createdAt,
        applications: applicationsWithScores,
      };
    } catch (error) {
      req.log.error(error);
      return reply.code(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Failed to fetch candidate details',
      });
    }
  },
);

app.post('/candidates', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 20, // 20 candidate creations per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req) => {
    const body = z
      .object({
        fullName: z.string().min(2).max(200),
        email: z.string().max(254).email().optional(),
        phone: z.string().max(50).optional(),
      })
      .parse(req.body);

    const candidate = await prisma.candidateProfile.create({
      data: { organizationId: req.user.organizationId, ...body },
    });
    return candidate;
  },
});

app.patch('/candidates/:candidateId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 30, // 30 updates per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z
      .object({ candidateId: z.string().uuid() })
      .parse(req.params);
    const body = z
      .object({
        fullName: z.string().min(2).max(200).optional(),
        email: z.string().max(254).email().optional(),
        phone: z.string().max(50).optional(),
      })
      .parse(req.body);

    const exists = await prisma.candidateProfile.findUnique({
      where: {
        id: params.candidateId,
        organizationId: req.user.organizationId,
      },
    });
    if (!exists)
      return reply.code(404).send({ message: 'Candidate not found' });

    const candidate = await prisma.candidateProfile.update({
      where: { id: params.candidateId },
      data: body,
    });
    return candidate;
  },
});

app.delete('/candidates/:candidateId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 15, // 15 deletions per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z
      .object({ candidateId: z.string().uuid() })
      .parse(req.params);

    const exists = await prisma.candidateProfile.findUnique({
      where: {
        id: params.candidateId,
        organizationId: req.user.organizationId,
      },
    });
    if (!exists)
      return reply.code(404).send({ message: 'Candidate not found' });

    // The candidate's applications, CVs, AI outputs and match rows go with them.
    const storageKeys = await prisma.$transaction(async (tx) => {
      const apps = await tx.application.findMany({
        where: { candidateProfileId: params.candidateId },
        select: { id: true },
      });
      const keys = await deleteApplicationsCascade(
        tx,
        apps.map((a) => a.id),
      );
      await tx.jobCandidateMatch.deleteMany({
        where: { candidateProfileId: params.candidateId },
      });
      await tx.candidateProfile.delete({ where: { id: params.candidateId } });
      return keys;
    });
    await removeCvFiles(storageKeys, req.log);
    return { message: 'Candidate deleted successfully' };
  },
});

// ========== APPLICATIONS ==========

app.get('/applications', { preHandler: requireAuth }, async (req) => {
  const query = z
    .object({
      limit: z.coerce.number().min(1).max(100).default(20),
      cursor: z.string().optional(),
      jobId: z.string().uuid().optional(),
      candidateId: z.string().uuid().optional(),
    })
    .parse(req.query);

  const where: any = {
    // Ensure applications belong to jobs in user's organization
    job: { organizationId: req.user.organizationId },
  };
  if (query.jobId) where.jobId = query.jobId;
  if (query.candidateId) where.candidateProfileId = query.candidateId;

  type ApplicationQuery = Parameters<typeof prisma.application.findMany>[0];
  const queryOptions: ApplicationQuery = {
    where,
    take: query.limit + 1,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      status: true,
      createdAt: true,
      job: { select: { id: true, title: true } },
      candidate: { select: { id: true, fullName: true, email: true } },
    },
  };

  if (query.cursor) {
    queryOptions.cursor = { id: query.cursor };
    queryOptions.skip = 1;
  }

  const rows = await prisma.application.findMany(queryOptions);

  const hasMore = rows.length > query.limit;
  const data = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore ? data[data.length - 1].id : null;

  return { data, nextCursor };
});

app.get(
  '/applications/:applicationId',
  { preHandler: requireAuth },
  async (req, reply) => {
    const params = z
      .object({ applicationId: z.string().uuid() })
      .parse(req.params);
    const application = await prisma.application.findUnique({
      where: {
        id: params.applicationId,
        job: { organizationId: req.user.organizationId },
      },
      select: {
        id: true,
        status: true,
        createdAt: true,
        job: {
          select: {
            id: true,
            title: true,
            description: true,
            requirements: true,
          },
        },
        candidate: {
          select: { id: true, fullName: true, email: true, phone: true },
        },
        cvDocuments: {
          select: { id: true, status: true, mimeType: true, createdAt: true },
        },
      },
    });
    if (!application)
      return reply.code(404).send({ message: 'Application not found' });
    return application;
  },
);

app.post('/jobs/:jobId/applications', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 25, // 25 applications per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).parse(req.params);

    // Verify Job belongs to user's organization
    const job = await prisma.job.findUnique({
      where: {
        id: params.jobId,
        organizationId: req.user.organizationId,
      },
    });

    if (!job) return reply.code(404).send({ message: 'Job not found' });

    const body = z
      .object({ candidateProfileId: z.string().uuid() })
      .parse(req.body);

    // The candidate must belong to this organization too, or another org's candidate could be linked and read.
    const candidate = await prisma.candidateProfile.findUnique({
      where: {
        id: body.candidateProfileId,
        organizationId: req.user.organizationId,
      },
      select: { id: true },
    });
    if (!candidate)
      return reply.code(404).send({ message: 'Candidate not found' });

    const application = await prisma.application.create({
      data: {
        jobId: params.jobId,
        candidateProfileId: body.candidateProfileId,
      },
    });
    return application;
  },
});

app.patch('/applications/:applicationId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 30, // 30 status updates per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z
      .object({ applicationId: z.string().uuid() })
      .parse(req.params);
    const body = z
      .object({
        status: z
          .enum([
            'APPLIED',
            'IN_REVIEW',
            'SHORTLISTED',
            'INTERVIEW',
            'OFFERED',
            'HIRED',
            'REJECTED',
          ])
          .optional(),
      })
      .parse(req.body);

    const exists = await prisma.application.findUnique({
      where: {
        id: params.applicationId,
        job: { organizationId: req.user.organizationId },
      },
    });
    if (!exists)
      return reply.code(404).send({ message: 'Application not found' });

    const application = await prisma.application.update({
      where: { id: params.applicationId },
      data: body,
    });
    return application;
  },
});

app.delete('/applications/:applicationId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 15, // 15 deletions per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z
      .object({ applicationId: z.string().uuid() })
      .parse(req.params);

    const exists = await prisma.application.findUnique({
      where: {
        id: params.applicationId,
        job: { organizationId: req.user.organizationId },
      },
    });
    if (!exists)
      return reply.code(404).send({ message: 'Application not found' });

    const storageKeys = await prisma.$transaction((tx) =>
      deleteApplicationsCascade(tx, [params.applicationId]),
    );
    await removeCvFiles(storageKeys, req.log);
    return { message: 'Application deleted successfully' };
  },
});

// ========== CV DOCUMENTS ==========

app.get('/cvs', { preHandler: requireAuth }, async (req) => {
  const query = z
    .object({
      limit: z.coerce.number().min(1).max(100).default(20),
      cursor: z.string().optional(),
      applicationId: z.string().uuid().optional(),
      status: z
        .enum(['UPLOADED', 'TEXT_EXTRACTED', 'AI_DONE', 'FAILED'])
        .optional(),
    })
    .parse(req.query);

  // Filter by organization via Application -> Job
  // Filter by organization via Application -> Job
  const where: any = {
    application: {
      job: { organizationId: req.user.organizationId },
    },
  };
  if (query.applicationId) where.applicationId = query.applicationId;
  if (query.status) where.status = query.status;

  type CvQuery = Parameters<typeof prisma.cvDocument.findMany>[0];
  const queryOptions: CvQuery = {
    where,
    take: query.limit + 1,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      status: true,
      mimeType: true,
      createdAt: true,
      updatedAt: true,
      errorMessage: true,
      failReason: true,
      application: {
        select: {
          id: true,
          candidate: { select: { id: true, fullName: true } },
          job: { select: { id: true, title: true } },
        },
      },
    },
  };

  if (query.cursor) {
    queryOptions.cursor = { id: query.cursor };
    queryOptions.skip = 1;
  }

  const rows = await prisma.cvDocument.findMany(queryOptions);

  const hasMore = rows.length > query.limit;
  const data = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore ? data[data.length - 1].id : null;

  return { data, nextCursor };
});

app.get('/cvs/:cvId', { preHandler: requireAuth }, async (req, reply) => {
  const params = z.object({ cvId: z.string().uuid() }).parse(req.params);
  const cv = await prisma.cvDocument.findUnique({
    where: {
      id: params.cvId,
      application: {
        job: { organizationId: req.user.organizationId },
      },
    },
    select: {
      id: true,
      status: true,
      mimeType: true,
      extractedText: true,
      createdAt: true,
      updatedAt: true,
      errorMessage: true,
      failReason: true,
      application: {
        select: {
          id: true,
          candidate: { select: { id: true, fullName: true, email: true } },
          job: { select: { id: true, title: true } },
        },
      },
    },
  });
  if (!cv) return reply.code(404).send({ message: 'CV not found' });

  // Return with extractedText preview for detail view
  const { extractedText: _fullText, ...rest } = cv;
  return {
    ...rest,
    extractedTextPreview: cv.extractedText
      ? cv.extractedText.slice(0, 500)
      : null,
    extractedTextLength: cv.extractedText?.length ?? 0,
  };
});

app.get('/cvs/:cvId/status', { preHandler: requireAuth }, async (req) => {
  const params = z.object({ cvId: z.string().uuid() }).parse(req.params);
  const cv = await prisma.cvDocument.findUnique({
    where: {
      id: params.cvId,
      application: {
        job: { organizationId: req.user.organizationId },
      },
    },
    select: {
      id: true,
      status: true,
      errorMessage: true,
      failReason: true,
      updatedAt: true,
      agentRun: true,
    },
  });
  return cv ?? { message: 'not found' };
});

// GET /cvs/:cvId/preview-url - Get presigned URL for PDF preview (inline)
app.get(
  '/cvs/:cvId/preview-url',
  { preHandler: requireAuth },
  async (req, reply) => {
    const params = z.object({ cvId: z.string().uuid() }).parse(req.params);

    const cv = await prisma.cvDocument.findUnique({
      where: {
        id: params.cvId,
        application: {
          job: { organizationId: req.user.organizationId },
        },
      },
      select: { id: true, storageKey: true, status: true },
    });

    if (!cv) {
      return reply.code(404).send({ message: 'CV not found' });
    }

    // Check fileStatus - file must be uploaded to S3
    if (cv.status === 'FAILED') {
      return reply.code(409).send({
        message: 'CV file is corrupted or failed to upload',
      });
    }

    try {
      const url = await getPresignedDownloadUrl(cv.storageKey, 300, 'inline');
      return {
        url,
        expiresIn: 300,
      };
    } catch (error) {
      app.log.error(error, 'Failed to generate presigned preview URL');
      return reply.code(500).send({
        message: 'Failed to generate preview URL',
      });
    }
  },
);

// GET /cvs/:cvId/download-url - Get presigned URL for PDF download (attachment)
app.get(
  '/cvs/:cvId/download-url',
  { preHandler: requireAuth },
  async (req, reply) => {
    const params = z.object({ cvId: z.string().uuid() }).parse(req.params);

    const cv = await prisma.cvDocument.findUnique({
      where: {
        id: params.cvId,
        application: {
          job: { organizationId: req.user.organizationId },
        },
      },
      select: { id: true, storageKey: true, status: true },
    });

    if (!cv) {
      return reply.code(404).send({ message: 'CV not found' });
    }

    if (cv.status === 'FAILED') {
      return reply.code(409).send({
        message: 'CV file is corrupted or failed to upload',
      });
    }

    try {
      // Short-lived: a leaked link stops working within minutes.
      const url = await getPresignedDownloadUrl(cv.storageKey, 300, 'attachment');
      return {
        url,
        expiresIn: 300,
      };
    } catch (error) {
      app.log.error(error, 'Failed to generate presigned download URL');
      return reply.code(500).send({
        message: 'Failed to generate download URL',
      });
    }
  },
);

app.get('/cvs/:cvId/ai', { preHandler: requireAuth }, async (req, reply) => {
  const params = z.object({ cvId: z.string().uuid() }).parse(req.params);

  const cv = await prisma.cvDocument.findUnique({
    where: {
      id: params.cvId,
      application: {
        job: { organizationId: req.user.organizationId },
      },
    },
    select: {
      id: true,
      status: true,
      errorMessage: true,
      failReason: true,
      aiOutputs: {
        select: { type: true, outputJson: true },
        orderBy: { createdAt: 'desc' },
      },
    },
  });

  if (!cv) return reply.code(404).send({ message: 'not found' });

  const skillsOut = cv.aiOutputs.find((o) => o.type === 'SKILLS');
  const summaryOut = cv.aiOutputs.find((o) => o.type === 'SUMMARY');

  const skills = Array.isArray((skillsOut?.outputJson as any)?.skills)
    ? ((skillsOut?.outputJson as any).skills as unknown[]).filter(
        (x): x is string => typeof x === 'string',
      )
    : [];
  // The worker writes contextualSummary; `summary` is the key older CVs were saved with.
  const summaryJson = summaryOut?.outputJson as any;
  const summary = [summaryJson?.contextualSummary, summaryJson?.summary].find((s) => typeof s === 'string' && s.trim()) ?? null;

  return {
    status: cv.status,
    skills,
    summary,
    errorMessage: cv.errorMessage ?? null,
    failReason: cv.failReason ?? null,
  };
});

app.post('/applications/:applicationId/cv', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 10, // Only 10 CV uploads per minute per IP
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z
      .object({ applicationId: z.string().uuid() })
      .parse(req.params);

    // Verify application belongs to user's organization
    const application = await prisma.application.findUnique({
      where: {
        id: params.applicationId,
        job: { organizationId: req.user.organizationId },
      },
    });
    if (!application)
      return reply.code(404).send({ message: 'Application not found' });

    const file = await req.file();
    if (!file) return reply.code(400).send({ message: 'file is required' });

    const buf = await file.toBuffer();
    // Checked by content, not by the client's file name or type.
    if (!isPdf(buf)) {
      return reply
        .code(415)
        .send({ message: 'Only PDF files are accepted' });
    }

    const storageKey = await putCvObject(buf);

    let cv;
    try {
      cv = await prisma.cvDocument.create({
        data: {
          applicationId: params.applicationId,
          storageKey,
          mimeType: 'application/pdf',
          status: 'UPLOADED',
        },
      });
    } catch (error) {
      // No row points at the file, so remove it rather than leave a CV in storage.
      await removeCvFiles([storageKey], req.log);
      throw error;
    }

    // enqueue processing
    await cvQueue.add('CV_PROCESS', { cvDocumentId: cv.id });

    return { cvDocumentId: cv.id, status: cv.status };
  },
});

app.delete('/cvs/:cvId', {
  preHandler: requireAuth,
  config: {
    rateLimit: {
      max: 15, // 15 CV deletions per minute
      timeWindow: '1 minute',
    },
  },
  handler: async (req, reply) => {
    const params = z.object({ cvId: z.string().uuid() }).parse(req.params);

    const cv = await prisma.cvDocument.findUnique({
      where: {
        id: params.cvId,
        application: {
          job: { organizationId: req.user.organizationId },
        },
      },
      select: { storageKey: true },
    });
    if (!cv) return reply.code(404).send({ message: 'CV not found' });

    await prisma.$transaction([
      prisma.aiOutput.deleteMany({ where: { cvDocumentId: params.cvId } }),
      prisma.cvDocument.delete({ where: { id: params.cvId } }),
    ]);
    await removeCvFiles([cv.storageKey], req.log);
    return { message: 'CV deleted successfully' };
  },
});

// ========== MATCHES & RANKINGS (Read-only) ==========

app.get(
  '/jobs/:jobId/matches',
  { preHandler: requireAuth },
  async (req, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).parse(req.params);
    const query = z
      .object({ sort: z.enum(['score_desc', 'score_asc']).optional() })
      .parse((req as any).query ?? {});

    const job = await prisma.job.findUnique({
      where: {
        id: params.jobId,
        organizationId: req.user.organizationId,
      },
      select: { requirements: true },
    });

    if (!job) return reply.code(404).send({ message: 'Job not found' });

    const jobRequirements = job.requirements as any;
    const jobSkills = Array.isArray(jobRequirements?.requiredSkills)
      ? (jobRequirements.requiredSkills as unknown[]).filter(
          (x): x is string => typeof x === 'string',
        )
      : [];

    const orderBy =
      query.sort === 'score_asc'
        ? { score: 'asc' as const }
        : { score: 'desc' as const };
    const matches = await prisma.jobCandidateMatch.findMany({
      where: { jobId: params.jobId },
      orderBy,
      select: {
        score: true,
        matchedSkills: true,
        missingSkills: true,
        updatedAt: true,
        candidate: {
          select: { id: true, fullName: true, email: true, phone: true },
        },
      },
    });

    return matches.map((m) => ({
      candidate: m.candidate,
      score: m.score,
      matchedSkills: Array.isArray(m.matchedSkills)
        ? (m.matchedSkills as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [],
      missingSkills: Array.isArray(m.missingSkills)
        ? (m.missingSkills as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [],
      jobRequiredSkills: jobSkills,
      updatedAt: m.updatedAt,
    }));
  },
);

app.get(
  '/jobs/:jobId/candidates',
  { preHandler: requireAuth },
  async (req, reply) => {
    try {
      const params = z.object({ jobId: z.string().uuid() }).parse(req.params);
      const query = z
        .object({ sort: z.enum(['score_desc', 'score_asc']).optional() })
        .parse((req as any).query ?? {});

      // Verify job ownership first
      const job = await prisma.job.findUnique({
        where: { id: params.jobId, organizationId: req.user.organizationId },
      });
      if (!job) return reply.code(404).send({ message: 'Job not found' });

      // Get all applications for this job (including those still processing)
      const applications = await prisma.application.findMany({
        where: { jobId: params.jobId },
        include: {
          candidate: {
            select: { id: true, fullName: true, email: true, phone: true },
          },
          cvDocuments: {
            select: { id: true, status: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });

      // Get match scores
      const matches = await prisma.jobCandidateMatch.findMany({
        where: { jobId: params.jobId },
        select: {
          candidateProfileId: true,
          score: true,
          matchedSkills: true,
          missingSkills: true,
          aiExplanation: true,
          breakdown: true,
        },
      });

      const matchMap = new Map(matches.map((m) => [m.candidateProfileId, m]));

      const result = applications.map((app) => {
        const match = matchMap.get(app.candidateProfileId);
        const cvDoc = app.cvDocuments[0];
        const cvStatus = cvDoc?.status;

        return {
          candidate: {
            id: app.candidate.id,
            name: app.candidate.fullName,
            email: app.candidate.email,
            phone: app.candidate.phone,
          },
          application: {
            id: app.id,
            status: app.status,
            createdAt: app.createdAt,
          },
          matchScore: match?.score ?? 0,
          matchedSkills: match?.matchedSkills ?? [],
          missingSkills: match?.missingSkills ?? [],
          aiExplanation: match?.aiExplanation ?? null,
          breakdown: match?.breakdown ?? null,
          cvStatus: cvStatus,
        };
      });

      // Sort by score if requested
      if (query.sort) {
        result.sort((a, b) => {
          return query.sort === 'score_asc'
            ? a.matchScore - b.matchScore
            : b.matchScore - a.matchScore;
        });
      }

      return { data: result };
    } catch (error) {
      req.log.error(error, 'Error in /jobs/:jobId/candidates');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  },
);

// Railway injects PORT, not APP_PORT
const port = Number(process.env.PORT || process.env.APP_PORT || 3001);

// Log environment status for debugging Railway deployment
console.log('🚀 Starting server with environment:', {
  nodeEnv: process.env.NODE_ENV,
  port: port,
  hasDatabase: !!process.env.DATABASE_URL,
  hasRedis: !!process.env.REDIS_URL,
  s3Endpoint: process.env.S3_ENDPOINT,
});

// Global error handlers
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} already in use`);
  }
  process.exit(1);
});
console.log(`Server listening on port ${port}`);
