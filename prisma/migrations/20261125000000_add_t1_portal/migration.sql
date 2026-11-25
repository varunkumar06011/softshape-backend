-- T1 Task Portal (Head Accountant master daily report). New tables only; nothing existing is altered.

CREATE TABLE "t1_users" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "t1_users_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "t1_users_outletId_username_key" ON "t1_users"("outletId", "username");
CREATE INDEX "t1_users_outletId_idx" ON "t1_users"("outletId");

CREATE TABLE "t1_reports" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "t1_reports_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "t1_reports_outletId_date_branch_key" ON "t1_reports"("outletId", "date", "branch");
CREATE INDEX "t1_reports_outletId_date_idx" ON "t1_reports"("outletId", "date");

CREATE TABLE "t1_report_revisions" (
    "id" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "savedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "t1_report_revisions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "t1_report_revisions_reportId_version_key" ON "t1_report_revisions"("reportId", "version");
CREATE INDEX "t1_report_revisions_outletId_createdAt_idx" ON "t1_report_revisions"("outletId", "createdAt");
