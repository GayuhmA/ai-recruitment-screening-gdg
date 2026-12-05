-- AlterTable
ALTER TABLE "Job" ADD COLUMN "criteria" JSONB;

-- AlterTable
ALTER TABLE "CvDocument" ADD COLUMN "agentRun" JSONB;
