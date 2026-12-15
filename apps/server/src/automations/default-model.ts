import { getValidPublished } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { OCW_PROVIDER_ID } from "../models/offered.js";

/** D42: the published org config's model as a bare id, when it is offered; else 409 default_model_unset. */
export async function orgDefaultModel(
  deps: Pick<ServerDeps, "db" | "config">,
  offered: () => Promise<string[]>,
): Promise<string> {
  const published = await getValidPublished(deps.db, deps.config.org.id, {
    origin: deps.config.publicUrl,
  });
  const model = (published?.config as { model?: unknown } | null | undefined)
    ?.model;
  const prefix = `${OCW_PROVIDER_ID}/`;
  if (
    typeof model === "string" &&
    model.startsWith(prefix) &&
    model.length > prefix.length &&
    (await offered()).includes(model.slice(prefix.length))
  )
    return model.slice(prefix.length);
  throw new HttpError(
    409,
    "default_model_unset",
    "Ask an administrator to set the default model in Org config.",
  );
}
