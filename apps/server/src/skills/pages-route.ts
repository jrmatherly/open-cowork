import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { memberOrPage } from "../http/member-access.js";
import { skillsPage } from "../http/pages.js";
import { type Principal, requireBrowser } from "../http/principal.js";
import { memberSkillsOn } from "./current.js";
import { writerOf } from "./service.js";
import { askToShare, sharedView, skillsPath, withdrawShare } from "./share.js";

/** `/skills`, where a member asks to share a private skill with everyone (D86). */
export function skillPageRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // With the flag off these answer as any unknown route.
  app.use("/skills/*", async (c, next) =>
    memberSkillsOn(deps) ? next() : c.notFound(),
  );
  app.use("/skills", async (c, next) => {
    if (c.req.method !== "HEAD") return next();
    return c.body(null, 405, { allow: "GET" });
  });

  app.get("/skills", async (c) => {
    c.header("cache-control", "no-store");
    // Under no-referrer a browser posts this page's forms with `Origin: null`, which the origin check refuses.
    c.header("referrer-policy", "same-origin");
    const m = await memberOrPage(deps, c);
    if ("page" in m) return m.page;
    return c.html(
      skillsPage(
        await sharedView(deps, m.access.user.id),
        skillsPath(deps) !== undefined,
      ),
    );
  });

  const browser = requireBrowser(deps, "public");
  const writer = (c: Context<AppEnv>) =>
    writerOf(c.var.principal as Principal, clientIp(c, deps.config));
  app.post("/skills/:id/ask", browser, async (c) => {
    const form = new URLSearchParams(await c.req.text());
    await askToShare(
      deps,
      writer(c),
      c.req.param("id"),
      form.get("reason") ?? "",
    );
    return c.redirect("/skills", 303);
  });
  app.post("/skills/:id/withdraw", browser, async (c) => {
    await withdrawShare(deps, writer(c), c.req.param("id"));
    return c.redirect("/skills", 303);
  });
  return app;
}
