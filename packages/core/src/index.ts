export const VERSION = "0.1.0";

export {
  type AuditEvent,
  type AuditRow,
  appendAudit,
  listAudit,
  verifyAuditChain,
} from "./audit/audit.js";
export {
  type AuthSecret,
  BRAND_ACCENTS,
  type Config,
  ConfigError,
  type Keyring,
  loadConfig,
  parseAuthSecrets,
  parseKeyring,
  type UpstreamClient,
  type UpstreamClients,
} from "./config/config.js";
export { isLocalhost } from "./config/env.js";
export { DecryptError, open, type Sealed, seal } from "./crypto/aead.js";
export { type Db, openDatabase } from "./db/connect.js";
export { latestMigration, migrate } from "./db/migrate.js";
export type { AutomationStatus } from "./db/schema.js";
export { sql, type Tx, withTx } from "./db/tx.js";
export {
  type DesktopManagedConfig,
  type DesktopSettings,
  desktopManagedConfig,
  desktopSettingsOf,
} from "./org-config/desktop.js";
export {
  type OrgAgentConfig,
  renderRemoteConfig,
} from "./org-config/render.js";
export {
  catalogTextProblem,
  OCW_DESKTOP_MCP_ID,
  OCW_PROVIDER_ID,
  OCW_TOOLS_MCP_ID,
  type OrgConfigCheck,
  type OrgConfigError,
  validateOrgConfig,
} from "./org-config/validate.js";
export {
  getPublished,
  getValidPublished,
  getVersion,
  listVersions,
  type OrgConfigRow,
  type OrgConfigVersion,
  publish,
  saveDraft,
} from "./org-config/versions.js";
export {
  hashToken,
  mintToken,
  parseToken,
  randomUserCode,
  TOKEN_PREFIX,
  type TokenKind,
} from "./tokens/tokens.js";
