import { expect, test } from "vitest";
import { desktopSettingsOf } from "./desktop.js";

test("no published config, or none for the desktop, gives no settings", () => {
  expect(desktopSettingsOf(null)).toEqual({});
  expect(desktopSettingsOf({})).toEqual({});
  expect(desktopSettingsOf({ model: "ocw-llms/m1" })).toEqual({});
});

test("a published ocw_desktop.prompt comes through", () => {
  expect(
    desktopSettingsOf({ ocw_desktop: { prompt: "Answer in plain English." } }),
  ).toEqual({ prompt: "Answer in plain English." });
});
