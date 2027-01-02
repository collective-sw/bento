/** Public surface for embedding the server in another process. */
export { startServer, type StartOptions, type RunningServer } from "./server.js";
export { ensureLocalPostgres, type LocalPostgres } from "./local-postgres.js";
export { databaseHolder, ServerAlreadyRunningError } from "./server-lock.js";
export { reservePort } from "./reserve-port.js";
export { recordServer, type ServerRecordHandle } from "./server-records.js";
export { embeddedPostgresInUse, ensureEmbeddedPostgres, type EmbeddedPostgres, type EmbeddedPostgresOptions } from "./embedded-postgres.js";
export { cannotRenewClaudeLogin, claudeLogins } from "./orchestrator/claude-login.js";
export { localAgentAuthEnv, localAgentAuthMounts } from "./orchestrator/agent-auth.js";
export { sameRepositoryLocation, duplicateRepositoryLocation } from "./repository-identity.js";
// The remote access token helpers are the "@bento/server/remote-access" entry,
// and the records of running servers "@bento/server/server-records". Neither
// loads any part of the server.
