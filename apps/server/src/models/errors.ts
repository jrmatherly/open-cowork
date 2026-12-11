import { HttpError } from "../http/errors.js";

// Each body is exactly `{error}`: the message stays empty.

/** D7 gate: a 6th user gets no key until the D7 decision is recorded. */
export class SeatLimitError extends HttpError {
  constructor() {
    super(403, "seat_limit_pending_d7");
  }
}

/** An override reset with no default to rebind the user's key to. */
export class DefaultBudgetMissing extends HttpError {
  constructor() {
    super(409, "default_budget_missing");
  }
}

/** No default budget yet: an unbound key would be unlimited in the plugin, so none is minted. */
export class BudgetNotConfigured extends HttpError {
  constructor() {
    super(503, "budget_not_configured");
  }
}

/**
 * CPA or the plugin did not answer: network errors, timeouts and 5xx. Code
 * `no_model_keys` when no one holds a key yet, so there was nothing to ask CPA
 * with; it stays this class so callers that treat an outage as "no models"
 * (`/api/opencode/config`) keep doing so.
 */
export class UpstreamUnavailable extends HttpError {
  constructor(
    code: "upstream_unavailable" | "no_model_keys" = "upstream_unavailable",
  ) {
    super(503, code);
  }
}

/** The management key was refused. Its own class so callers back off instead of retrying into a ban. */
export class CpaAuthFailed extends HttpError {
  constructor() {
    super(503, "upstream_unavailable");
  }
}
