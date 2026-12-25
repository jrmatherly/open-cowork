import { describe, expect, test } from "vitest";
import { cliPage } from "../wellknown/cli-page.js";
import {
  enterPage,
  REFUSALS,
  refusalPage,
  waitPage,
} from "../workspaces/wait-page.js";
import {
  badSchemePage,
  type ConnectionRow,
  connectCancelledPage,
  connectedPage,
  connectFailedPage,
  connectionsPage,
  deviceApprovePage,
  deviceDonePage,
  deviceEntryPage,
  handoffPage,
  homePage,
  type layout,
  liveArtifactsPage,
  notMemberPage,
  signInAgainPage,
  signInFailedPage,
  skillsPage,
  tooManyAttemptsPage,
} from "./pages.js";

const connection: ConnectionRow = {
  id: "github",
  name: "GitHub",
  status: "connected",
  label: "jason",
  connectUrl: "/x",
  allowAutomations: true,
  keepsGrant: true,
};

test.each<[string, ReturnType<typeof layout>]>([
  ["sign-in failed", signInFailedPage()],
  ["unsupported app", badSchemePage()],
  ["no access", notMemberPage("eng_team")],
  ["opening OpenWork", handoffPage("openwork://x")],
  ["device code", deviceEntryPage("Not found.")],
  [
    "device approval",
    deviceApprovePage({
      userCode: "ABCDEFGH",
      shownCode: "ABCD-EFGH",
      age: "1 minute ago",
      orgName: "Example Org",
      email: "member@example.test",
    }),
  ],
  ["device done", deviceDonePage()],
  ["sign in again", signInAgainPage("/home")],
  ["too many attempts", tooManyAttemptsPage()],
  [
    "home",
    homePage({
      email: "member@example.test",
      workspaces: true,
      cloudChats: true,
      skills: true,
      liveArtifacts: true,
    }),
  ],
  ["connected accounts", connectionsPage([connection])],
  ["no connected accounts", connectionsPage([])],
  ["no skills", skillsPage([], "open")],
  ["no live artifacts", liveArtifactsPage([])],
  [
    "live artifacts",
    liveArtifactsPage([
      {
        id: "a",
        title: "Board",
        revisionId: "r",
        author: "admin@example.test",
        calls: [{ tool: "mail_read", arguments: { q: "x" } }],
        allowed: false,
      },
    ]),
  ],
  ["connected", connectedPage("GitHub")],
  ["connection cancelled", connectCancelledPage()],
  ["connection failed", connectFailedPage()],
  ["CLI", cliPage("https://cowork.example.test")],
  ["workspace wait", waitPage("starting", 3)],
  ["workspace enter", enterPage()],
  ...Object.entries(REFUSALS).map(
    ([code, page]): [string, ReturnType<typeof layout>] => [
      code,
      refusalPage(page),
    ],
  ),
])("every_page_links_the_stylesheet: %s", async (_name, page) => {
  const html = String(await page);
  const count = (s: string) => html.split(s).length - 1;
  expect(count('<link rel="stylesheet" href="/_cowork/pages.css">')).toBe(1);
  expect(count('<meta name="color-scheme" content="light dark">')).toBe(1);
  expect(count("<main>")).toBe(1);
  expect(html).not.toMatch(/<style|style=/);
});

describe("access pages", () => {
  test("name the configured users group", async () => {
    expect(String(await notMemberPage("eng_team"))).toContain(
      "add you to eng_team.",
    );
    expect(String(await signInFailedPage("eng_team"))).toContain(
      "add you to eng_team.",
    );
  });

  test("escape the group name", async () => {
    expect(String(await notMemberPage("<b>x</b>"))).toContain(
      "&lt;b&gt;x&lt;/b&gt;",
    );
  });
});
