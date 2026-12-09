import { HttpError } from "../http/errors.js";

// Each body is exactly `{error}`: the message stays empty.

/** D7 gate: a 6th user gets no key until the D7 decision is recorded. */
export class SeatLimitError extends HttpError {
  constructor() {
    super(403, "seat_limit_pending_d7");
  }
}

/** No default budget yet: an unbound key would be unlimited in the plugin, so none is minted. */
export class BudgetNotConfigured extends HttpError {
  constructor() {
    super(503, "budget_not_configured");
  }
}

/** CPA or the plugin did not answer: network errors, timeouts and 5xx. */
export class UpstreamUnavailable extends HttpError {
  constructor() {
    super(503, "upstream_unavailable");
  }
}

/** The management key was refused. Its own class so callers back off instead of retrying into a ban. */
export class CpaAuthFailed extends HttpError {
  constructor() {
    super(503, "upstream_unavailable");
  }
}
