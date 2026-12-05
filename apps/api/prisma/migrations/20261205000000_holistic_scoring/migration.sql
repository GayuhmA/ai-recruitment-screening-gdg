-- AlterTable
ALTER TABLE "Job" ADD COLUMN "scoringWeights" JSONB,
ADD COLUMN "marketInsight" JSONB;

-- AlterTable
ALTER TABLE "JobCandidateMatch" ADD COLUMN "breakdown" JSONB;
