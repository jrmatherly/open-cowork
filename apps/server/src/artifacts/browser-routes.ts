import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { memberOrPage } from "../http/member-access.js";
import { liveArtifactsPage } from "../http/pages.js";
import { type Principal, requireBrowser } from "../http/principal.js";
import { allowArtifact, disallowArtifact, pinnedLive } from "./pages.js";

/** `/artifacts`, where a member allows a pinned live artifact to read their data (D106). */
export function artifactPageRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("/artifacts", async (c, next) => {
    if (c.req.method !== "HEAD") return next();
    return c.body(null, 405, { allow: "GET" });
  });

  app.get("/artifacts", async (c) => {
    c.header("cache-control", "no-store");
    // Under no-referrer a browser posts this page's forms with `Origin: null`, which the origin check refuses.
    c.header("referrer-policy", "same-origin");
    const m = await memberOrPage(deps, c);
    if ("page" in m) return m.page;
    return c.html(
      liveArtifactsPage(
        await pinnedLive(deps, m.access.user.id),
        c.req.query("changed") !== undefined,
      ),
    );
  });

  const browser = requireBrowser(deps, "public");
  const by = (c: Context<AppEnv>) => ({
    userId: (c.var.principal as Principal).userId,
    ip: clientIp(c, deps.config),
  });
  app.post("/artifacts/:id/allow", browser, async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const current = await allowArtifact(
      deps,
      by(c),
      c.req.param("id"),
      form.get("revision") ?? "",
    );
    return c.redirect(current ? "/artifacts" : "/artifacts?changed", 303);
  });
  app.post("/artifacts/:id/stop", browser, async (c) => {
    await disallowArtifact(deps, by(c), c.req.param("id"));
    return c.redirect("/artifacts", 303);
  });
  return app;
}
