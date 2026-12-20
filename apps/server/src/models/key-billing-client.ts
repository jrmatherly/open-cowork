import { AuthBackoff } from "./auth-backoff.js";
import { type CpaHttpOptions, cpaCall, cpaJson } from "./cpa-http.js";
import { UpstreamUnavailable } from "./errors.js";
import type { KeyBillingPort } from "./llm-keys.js";
import { anchorMatches, nextAnchors } from "./plan-schedule.js";

const BASE = "/v0/management/plugins/cpa-key-billing";
const PRICE_BATCH = 50;
const WEEK_S = 604_800;
const DAY_S = 86_400;

export type PriceRow = {
  model_id: string;
  currency?: "USD";
  input_per_1m: number;
  output_per_1m: number;
  cache_read_per_1m?: number;
  cache_write_per_1m?: number;
  source: string;
  in_models: boolean;
};

export type KeyRowDimension = {
  metric: "amount" | "tokens" | "requests";
  limit: number;
  used: number;
  remaining: number;
  used_percent: number;
  blocked: boolean;
};

export type KeyRowWindow = {
  id: string;
  name: string;
  period_seconds: number;
  started: boolean;
  blocked: boolean;
  start_at?: string;
  end_at?: string;
  dimensions: KeyRowDimension[];
};

/** The plugin's view of one key; its quota fields sit at the top level. */
export type KeyRow = {
  scope: string;
  preview?: string;
  label?: string;
  in_config: boolean;
  deleted_at?: string;
  plan_id?: string;
  plan_name?: string;
  concurrency_limit: number;
  current_concurrency: number;
  blocked: boolean;
  unlimited: boolean;
  retry_at?: string;
  route_bindings?: RouteBindings;
  windows: KeyRowWindow[];
};

/** A key's routes (null when never bound) and its inline rule fields, which PUT takes back as they came. */
export type RouteBindings = {
  route_ids: string[] | null;
  [rule: string]: unknown;
};

export type PlanWindow = {
  id: string;
  name: string;
  period_seconds: number;
  amount: number;
  cycle_anchor_at?: string;
};

export type PlanRow = { id: string; name: string; windows: PlanWindow[] };

export type PlanAmounts = {
  weeklyUsd: number;
  dailyUsd: number;
  weeklyReset: string;
};

/** cpa-key-billing's management routes: keys, bindings, plans and prices. */
export class KeyBillingClient implements KeyBillingPort {
  private readonly o: CpaHttpOptions & { backoff: AuthBackoff };
  private readonly now: () => number;

  constructor(o: CpaHttpOptions) {
    this.now = o.now ?? Date.now;
    this.o = {
      ...o,
      backoff: o.backoff ?? new AuthBackoff({ now: this.now, log: () => {} }),
    };
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const res = await cpaCall(
      this.o,
      method,
      `${BASE}${path}`,
      body === undefined ? {} : { body },
    );
    if (!res.ok) throw new UpstreamUnavailable();
    return res;
  }

  async syncKeys(all: string[]): Promise<void> {
    await this.send("POST", "/keys/sync", { keys: all, allow_empty: false });
  }

  async bindPlan(scope: string, planId: string): Promise<void> {
    await this.send("POST", "/keys/bind", { scope, plan_id: planId });
  }

  async unbind(scope: string): Promise<void> {
    await this.send("POST", "/keys/unbind", { scope });
  }

  async setConcurrency(scope: string, limit: number): Promise<void> {
    await this.send("POST", "/keys/concurrency", {
      scope,
      concurrency_limit: limit,
    });
  }

  /** Replaces the scope's whole route bindings with `keep` (routes and rules) plus this route. */
  async bindRoute(
    scope: string,
    routeId: string,
    keep?: RouteBindings,
  ): Promise<void> {
    const ids = (keep?.route_ids ?? []).filter((id) => id !== routeId);
    await this.send("PUT", "/keys/routes", {
      scope,
      bindings: { ...keep, route_ids: [...ids, routeId] },
    });
  }

  async setLabel(scope: string, label: string): Promise<void> {
    await this.send("POST", "/keys/label", { scope, label });
  }

  /** A full fresh allowance for each key, plan unchanged; the window ends stay (p: internal/billing/quota_reset.go @ v1.5.6). */
  async resetKeys(scopes: string[]): Promise<void> {
    if (scopes.length === 0) throw new Error("resetKeys needs a scope");
    // The plugin decodes this body strictly: send these two keys only.
    await this.send("POST", "/keys/reset", { mode: "all", scopes });
  }

  async listKeys(): Promise<KeyRow[]> {
    return (
      (await cpaJson<{ keys?: KeyRow[] }>(await this.send("GET", "/keys")))
        .keys ?? []
    );
  }

  async listPlans(): Promise<PlanRow[]> {
    return (
      (await cpaJson<{ plans?: PlanRow[] }>(await this.send("GET", "/plans")))
        .plans ?? []
    );
  }

  /** Prices for the named models, 50 per request; the response is a bare array. */
  async listPrices(modelIds: string[]): Promise<PriceRow[]> {
    const rows: PriceRow[] = [];
    for (let i = 0; i < modelIds.length; i += PRICE_BATCH) {
      const q = new URLSearchParams();
      for (const id of modelIds.slice(i, i + PRICE_BATCH))
        q.append("model", id);
      q.set("include_custom", "false");
      const batch = await cpaJson<PriceRow[]>(
        await this.send("GET", `/prices?${q}`),
      );
      if (!Array.isArray(batch)) throw new UpstreamUnavailable();
      rows.push(...batch);
    }
    return rows;
  }

  /** A weekly window and a daily cap, both anchored at `weeklyReset` (the plugin refuses mixed modes). */
  async createPlan(p: { name: string } & PlanAmounts): Promise<string> {
    const anchors = nextAnchors(p.weeklyReset, new Date(this.now()));
    const res = await this.send("POST", "/plans", {
      name: p.name,
      currency: "USD",
      shared_quota: false,
      windows: [
        {
          name: "weekly",
          period_seconds: WEEK_S,
          amount: p.weeklyUsd,
          cycle_anchor_at: anchors.weekly,
        },
        {
          name: "daily",
          period_seconds: DAY_S,
          amount: p.dailyUsd,
          cycle_anchor_at: anchors.daily,
        },
      ],
    });
    const body = await cpaJson<{ plan?: { id?: unknown } }>(res);
    if (typeof body.plan?.id !== "string") throw new UpstreamUnavailable();
    return body.plan.id;
  }

  /**
   * Changes the amounts and keeps each window's id and anchor: a window sent
   * without its id resets every bound key's spend. Only a changed reset time
   * sends new anchors, which resets the windows on purpose.
   */
  async updatePlan(id: string, p: PlanAmounts): Promise<void> {
    const plan = (await this.listPlans()).find((x) => x.id === id);
    if (plan === undefined) throw new UpstreamUnavailable();
    const weekly = plan.windows.find((w) => w.period_seconds === WEEK_S);
    const moved =
      weekly?.cycle_anchor_at === undefined ||
      !anchorMatches(weekly.cycle_anchor_at, p.weeklyReset);
    const anchors = nextAnchors(p.weeklyReset, new Date(this.now()));
    const windows = plan.windows.map((w) => {
      const isWeek = w.period_seconds === WEEK_S;
      const amount = isWeek
        ? p.weeklyUsd
        : w.period_seconds === DAY_S
          ? p.dailyUsd
          : w.amount;
      return {
        ...w,
        amount,
        ...(moved && {
          cycle_anchor_at: isWeek ? anchors.weekly : anchors.daily,
        }),
      };
    });
    await this.send("PATCH", "/plans", { id, windows });
  }
}
