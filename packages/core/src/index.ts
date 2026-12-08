export const VERSION = "0.1.0";

export {
  type AuthSecret,
  type Config,
  ConfigError,
  type Keyring,
  loadConfig,
  parseAuthSecrets,
  parseKeyring,
} from "./config/config.js";
