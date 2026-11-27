-- CreateEnum
CREATE TYPE "SummaryJobStatus" AS ENUM ('QUEUED', 'UPLOADING', 'READING_PDF', 'ANALYZING_CONTENT', 'GENERATING_SUMMARY', 'VALIDATING_SUMMARY', 'SAVING_SUMMARY', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "summary_jobs" (
    "id" TEXT NOT NULL,
    "bookId" TEXT NOT NULL,
    "userId" TEXT,
    "status" "SummaryJobStatus" NOT NULL DEFAULT 'QUEUED',
    "activeKey" TEXT,
    "input" TEXT,
    "model" TEXT,
    "partsDone" INTEGER NOT NULL DEFAULT 0,
    "partsTotal" INTEGER NOT NULL DEFAULT 0,
    "partsReused" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "diagnostics" JSONB,
    "geminiFile" TEXT,
    "summaryId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "summary_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "summary_jobs_activeKey_key" ON "summary_jobs"("activeKey");

-- CreateIndex
CREATE INDEX "summary_jobs_bookId_startedAt_idx" ON "summary_jobs"("bookId", "startedAt");

-- AddForeignKey
ALTER TABLE "summary_jobs" ADD CONSTRAINT "summary_jobs_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "books"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "summary_jobs" ADD CONSTRAINT "summary_jobs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

