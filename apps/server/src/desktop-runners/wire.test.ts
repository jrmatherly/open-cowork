import {
  automationDesktopRunnerRegistrationSchema,
  desktopRunnerInventorySchema,
} from "@open-cowork/contract";
import { expect, test } from "vitest";
import {
  inventory,
  registration,
  STOCK_CAPABILITIES,
} from "../testing/fake-runner.js";
import { Inventory, Registration, SessionReport } from "./wire.js";

const registers = (over: Record<string, unknown>) =>
  Registration.safeParse(registration(over)).success;

test("the_fixtures_are_what_the_client_sends", () => {
  expect(
    automationDesktopRunnerRegistrationSchema.safeParse(registration()).success,
  ).toBe(true);
  expect(desktopRunnerInventorySchema.safeParse(inventory()).success).toBe(
    true,
  );
});

test("a_runner_id_is_counted_in_code_points", () => {
  // The database counts code points; four emoji are eight UTF-16 units.
  expect(registers({ runnerId: "😀".repeat(4) })).toBe(false);
  expect(registers({ runnerId: "😀".repeat(8) })).toBe(true);
  expect(registers({ runnerId: "r".repeat(80) })).toBe(true);
  expect(registers({ runnerId: "r".repeat(81) })).toBe(false);
  expect(registers({ runnerId: "desktop\u0000-1" })).toBe(false);
});

test("repeated_capabilities_are_kept_once", () => {
  const r = Registration.parse(
    registration({
      capabilities: [...STOCK_CAPABILITIES, "remote_session_v1"],
    }),
  );
  expect(r.capabilities).toEqual(STOCK_CAPABILITIES);
});

test("an_inventory_is_bounded_and_storable", () => {
  const ws = inventory().workspaces[0];
  const ok = (over: Record<string, unknown>) =>
    Inventory.safeParse(inventory(over)).success;
  expect(ok({ workspaces: [] })).toBe(true);
  expect(ok({ workspaces: Array(50).fill(ws) })).toBe(true);
  expect(ok({ workspaces: Array(51).fill(ws) })).toBe(false);
  expect(ok({ workspaces: [{ ...ws, name: "a\u0000b" }] })).toBe(false);
  expect(ok({ workspaces: [{ ...ws, name: "\ud800" }] })).toBe(false);
  expect(
    ok({
      computer: { ...inventory().computer, label: "x".repeat(300) },
    }),
  ).toBe(false);
});

test("a_session_report_is_read_without_its_sessions", () => {
  expect(
    SessionReport.parse({
      access: "all",
      chosen: true,
      sessions: [{ title: "private" }],
    }),
  ).toEqual({ access: "created", chosen: true });
  expect(SessionReport.parse({ access: "off", sessions: [] })).toEqual({
    access: "off",
    chosen: null,
  });
  expect(
    SessionReport.safeParse({ access: "some", sessions: [] }).success,
  ).toBe(false);
});
