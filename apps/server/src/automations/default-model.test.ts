import { beforeEach, expect, test } from "vitest";
import { HttpError } from "../http/errors.js";
import { publishModel } from "../testing/agents.js";
import { forEachServerEngine } from "../testing/kit.js";
import { orgDefaultModel } from "./default-model.js";

forEachServerEngine("org default model (D42)", ({ db, config }) => {
  const deps = { db, config };
  const offered = async () => ["m1"];
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.org_config_versions").execute();
  });

  test("the published ocw-llms model, bare, when offered", async () => {
    await publishModel(deps, "ocw-llms/m1");
    expect(await orgDefaultModel(deps, offered)).toBe("m1");
  });

  test("anything else is 409 default_model_unset with the message", async () => {
    const refused = async () => {
      const e = await orgDefaultModel(deps, offered).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(HttpError);
      expect(e).toMatchObject({
        status: 409,
        code: "default_model_unset",
        message: "Ask an administrator to set the default model in Org config.",
      });
    };
    await refused();
    for (const model of ["other/m1", "ocw-llms/", "ocw-llms/m2"]) {
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      await publishModel(deps, model);
      await refused();
    }
  });
});
