-- MCP OAuth: authorization codes and consent requests move from process memory to tables, so the
-- OAuth flow works when the API runs more than one instance. Both tables are new and additive;
-- their rows live for minutes, so nothing is migrated: an authorization in flight at deploy time
-- starts again.

-- CreateTable
CREATE TABLE "McpOAuthCode" (
    "codeHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "userId" TEXT NOT NULL,
    "authGeneration" INTEGER NOT NULL,
    "organizationId" TEXT,
    "clientId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "codeChallengeMethod" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "resource" TEXT NOT NULL,

    CONSTRAINT "McpOAuthCode_pkey" PRIMARY KEY ("codeHash")
);

-- CreateTable
CREATE TABLE "McpOAuthPendingAuthorization" (
    "idHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "csrfToken" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT,
    "authGeneration" INTEGER NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientName" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "state" TEXT,
    "codeChallenge" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "requestedOrganizationId" TEXT,
    "issuer" TEXT NOT NULL,
    "resource" TEXT NOT NULL,

    CONSTRAINT "McpOAuthPendingAuthorization_pkey" PRIMARY KEY ("idHash")
);

-- CreateIndex
CREATE INDEX "McpOAuthCode_expiresAt_idx" ON "McpOAuthCode"("expiresAt");

-- CreateIndex
CREATE INDEX "McpOAuthCode_createdAt_idx" ON "McpOAuthCode"("createdAt");

-- CreateIndex
CREATE INDEX "McpOAuthCode_userId_createdAt_idx" ON "McpOAuthCode"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "McpOAuthPendingAuthorization_expiresAt_idx" ON "McpOAuthPendingAuthorization"("expiresAt");

-- CreateIndex
CREATE INDEX "McpOAuthPendingAuthorization_createdAt_idx" ON "McpOAuthPendingAuthorization"("createdAt");

-- CreateIndex
CREATE INDEX "McpOAuthPendingAuthorization_userId_createdAt_idx" ON "McpOAuthPendingAuthorization"("userId", "createdAt");
