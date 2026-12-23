import { readFile } from "node:fs/promises";
import { E2E_ADMIN, E2E_MEMBER } from "@open-cowork/server/testing/e2e";
import { expect, test } from "@playwright/test";
import { ADMIN_URL, expectAccessible, PUBLIC_URL, signIn } from "./fixtures";

// A BOM, CRLF, HTML, a hidden character and a trailing newline.
const TEXT =
  "\uFEFF---\r\nname: meeting-notes\r\ndescription: Writes notes.\r\n---\r\n\r\n<b>Write</b> them.\u200B\n";

test("a member asks to share a skill, an admin approves the exact text and gets the file", async ({
  browser,
}) => {
  // The skill is made as the desktop makes it: a handoff, then the Library's create.
  const member = await (await browser.newContext()).newPage();
  await signIn(member, PUBLIC_URL, E2E_MEMBER, "/skills");
  await expect(member.getByText("You have no skills yet.")).toBeVisible();
  const handoff = await member.request.get(
    `${PUBLIC_URL}/auth/desktop-handoff?scheme=openwork`,
  );
  const grant = /grant=(ocw_g_[A-Za-z0-9_-]+)/.exec(await handoff.text())?.[1];
  const exchanged = await member.request.post(
    `${PUBLIC_URL}/v1/auth/desktop-handoff/exchange`,
    { data: { grant } },
  );
  const { token } = (await exchanged.json()) as { token: string };
  const made = await member.request.post(`${PUBLIC_URL}/v1/plugins`, {
    headers: { authorization: `Bearer ${token}` },
    data: {
      name: "Meeting notes",
      components: [
        {
          type: "skill",
          input: { rawSourceText: TEXT, metadata: { name: "meeting-notes" } },
        },
      ],
    },
  });
  expect(made.status()).toBe(200);

  await member.goto(`${PUBLIC_URL}/home`);
  await member.getByRole("link", { name: "Your skills" }).click();
  await expect(member.getByText("Private. Only you can use it.")).toBeVisible();
  await expectAccessible(member);
  await member.getByLabel("Reason (optional)").fill("We all <i>need</i> it");
  await member
    .getByRole("button", { name: "Ask to share with everyone" })
    .click();
  await expect(member.getByText("Waiting for an administrator")).toBeVisible();
  await expect(member.getByText("We all <i>need</i> it")).toBeVisible();
  await expectAccessible(member);

  const admin = await (await browser.newContext()).newPage();
  await signIn(admin, ADMIN_URL, E2E_ADMIN, "/admin/requests");
  await admin
    .getByRole("button", {
      name: `Review meeting-notes from ${E2E_MEMBER.email}`,
    })
    .click();
  await expect(admin.getByText("<b>Write</b> them.")).toBeVisible();
  await expect(admin.getByText("U+200B (1, first on line 6)")).toBeVisible();
  await expectAccessible(admin);
  admin.once("dialog", (d) => void d.accept());
  await admin.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(
    admin.getByText("skills/meeting-notes/SKILL.md", { exact: true }),
  ).toBeVisible();
  const downloading = admin.waitForEvent("download");
  await admin.getByRole("link", { name: "Download SKILL.md" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("SKILL.md");
  const bytes = await readFile(await download.path());
  // PGlite drops a leading BOM on read; PostgreSQL keeps it.
  const sent = Buffer.from(
    process.env.TEST_PG_URL ? TEXT : TEXT.replace("\uFEFF", ""),
  );
  expect(bytes.equals(sent)).toBe(true);
  await expectAccessible(admin);

  await member.reload();
  await expect(
    member.getByText("Approved, waiting to be published"),
  ).toBeVisible();
  await expect(member.getByRole("button")).toHaveCount(0);
});
