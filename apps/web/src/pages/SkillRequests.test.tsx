import { act } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { when } from "../api/admin";
import {
  alertText,
  at,
  button,
  cleanup,
  confirmWith,
  ME,
  noContent,
  refuse,
  row,
  serve,
  statusText,
  writes,
} from "../test-admin";

const LIST = "/api/admin/skill-requests";
const TEXT =
  "\uFEFF---\r\nname: notes\r\n---\r\n<b>Bold</b> **caf\u00e9**\r\n\n";
const WAITING = {
  id: "r1",
  userId: "u2",
  email: "bea@x.test",
  name: "notes",
  title: "Meeting notes",
  reason: "The whole team writes these",
  status: "pending",
  inOrg: "absent",
  sha256: "a".repeat(64),
  size: 1234,
  createdAt: "2026-12-19T09:00:00.000Z",
  reviewedBy: null,
  reviewedAt: null,
};
const OTHER = {
  ...WAITING,
  id: "r2",
  userId: "u3",
  email: null,
  name: "recipes",
  title: "Recipes",
  reason: null,
};
const APPROVED = {
  ...WAITING,
  status: "approved",
  reviewedBy: "a@x",
  reviewedAt: "2026-12-20T09:00:00.000Z",
};
const DETAIL = { text: TEXT, current: null, path: "skills/notes/SKILL.md" };

const REVIEW = "Review notes from bea@x.test";
const GET_FILE = `Get the file for notes from bea@x.test, approved ${when(APPROVED.reviewedAt)}`;

let blobs: Blob[];
beforeEach(() => {
  blobs = [];
  // jsdom has neither function.
  URL.createObjectURL = (b) => {
    blobs.push(b as Blob);
    return `blob:http://admin.test/${blobs.length}`;
  };
  URL.revokeObjectURL = () => {};
});
afterEach(cleanup);

/** The page with these skill requests, and no usage requests. */
async function page(requests: unknown, extra: Record<string, unknown> = {}) {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/requests": { requests: [] },
    [`GET ${LIST}`]: Array.isArray(requests)
      ? { enabled: true, requests }
      : requests,
    ...extra,
  });
  return { calls, c: await at("/admin/requests") };
}

const click = (c: HTMLElement, name: string) =>
  act(async () => button(c, name).click());
const lists = (calls: Request[]) =>
  calls.filter((r) => new URL(r.url).pathname === LIST).length;
const headings = (c: HTMLElement) =>
  [...c.querySelectorAll("h1, h2, h3, h4")].map(
    (h) => `${h.tagName} ${h.textContent}`,
  );
const cells = (r: HTMLElement) =>
  [...r.querySelectorAll("td")].map((td) => td.textContent);
const texts = (c: HTMLElement) =>
  [...c.querySelectorAll("pre")].map((p) => p.textContent);

function deferred() {
  let resolve: (r: Response) => void = () => {};
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it("renders_nothing_when_member_skills_are_off", async () => {
  const { c } = await page({ enabled: false, requests: [] });
  expect(headings(c)).toEqual(["H1 Requests", "H2 Usage", "H3 Waiting"]);
  expect(alertText(c)).toEqual([]);
});

it("lists_waiting_and_reviewed_requests", async () => {
  const { c } = await page([
    WAITING,
    OTHER,
    { ...APPROVED, id: "r3", name: "one" },
    { ...APPROVED, id: "r4", name: "two", inOrg: "same" },
    // Declined, though someone else published the same text.
    { ...APPROVED, id: "r5", name: "three", status: "denied", inOrg: "same" },
  ]);
  expect(cells(row(c, "bea@x.test"))).toEqual([
    "bea@x.test",
    "notes: Meeting notes",
    "The whole team writes these",
    when(WAITING.createdAt),
    "Review",
  ]);
  expect(cells(row(c, "recipes")).slice(0, 3)).toEqual([
    "u3",
    "recipes: Recipes",
    "—",
  ]);
  expect(cells(row(c, "one:")).slice(2)).toEqual([
    "Approved, waiting to be published",
    "a@x",
    when(APPROVED.reviewedAt),
    "Get the file",
  ]);
  expect(cells(row(c, "two:"))[2]).toBe("Published");
  expect(cells(row(c, "three:"))[2]).toBe("Declined");
  expect(row(c, "three:").querySelector("button")).toBeNull();
  // Approving is offered only beside the text.
  expect(button(c, "Approve")).toBeUndefined();
});

it("an_approval_replaced_by_a_later_one_offers_no_file", async () => {
  const { c } = await page([
    { ...APPROVED, id: "r1", title: "First" },
    // Another member's later request for the same skill.
    {
      ...APPROVED,
      id: "r2",
      userId: "u3",
      title: "Second",
      reviewedAt: "2026-12-21T09:00:00.000Z",
    },
  ]);
  expect(cells(row(c, "notes: First"))[2]).toBe(
    "Approved, replaced by a later approval",
  );
  expect(row(c, "notes: First").querySelector("button")).toBeNull();
  expect(cells(row(c, "notes: Second"))[2]).toBe(
    "Approved, waiting to be published",
  );
  expect(row(c, "notes: Second").querySelector("button")).not.toBeNull();
});

it("a_text_the_organization_has_changed_since_is_not_waiting", async () => {
  const row1 = { ...APPROVED, inOrg: "different" };
  const { c } = await page([row1], {
    [`GET ${LIST}/r1`]: {
      ...row1,
      ...DETAIL,
      current: { text: "Newer", sha256: "b".repeat(64) },
    },
  });
  expect(cells(row(c, "notes: Meeting"))[2]).toBe(
    "Approved; the organization's skill has different text",
  );
  await click(c, GET_FILE);
  expect(c.textContent).toContain("only if it should replace the text below");
  expect(texts(c)).toEqual([TEXT, "Newer"]);
});

it("an_approval_shows_what_the_organization_has_now_not_when_the_review_opened", async () => {
  for (const inOrg of ["unknown", "different"]) {
    confirmWith(true);
    let approved = false;
    const { c } = await page([WAITING], {
      [`GET ${LIST}/r1`]: () =>
        approved
          ? { ...APPROVED, ...DETAIL, inOrg }
          : { ...WAITING, ...DETAIL },
      [`POST ${LIST}/r1/approve`]: () => {
        approved = true;
        return noContent();
      },
    });
    await click(c, REVIEW);
    await click(c, "Approve");
    expect(c.textContent, inOrg).toContain("Approved: notes");
    expect(c.textContent, inOrg).not.toContain("unchanged, as");
    cleanup();
  }
});

it("nobody_is_told_to_commit_while_the_organizations_skills_are_unknown", async () => {
  const unknown = { ...APPROVED, inOrg: "unknown" };
  // The list was read before the server restarted, the detail after.
  const { c } = await page([APPROVED], {
    [`GET ${LIST}/r1`]: { ...unknown, ...DETAIL },
  });
  await click(c, GET_FILE);
  expect(c.textContent).toContain("Do not commit this file yet");
  expect(c.textContent).not.toContain("unchanged, as");
  cleanup();

  const later = await page([unknown]);
  expect(cells(row(later.c, "notes: Meeting"))[2]).toBe(
    "Approved; not known yet whether it is published",
  );
});

it("one_list_failing_does_not_hide_the_other", async () => {
  const { c } = await page([WAITING], {
    "GET /api/admin/requests": () => refuse(500, "boom", "Usage broke"),
  });
  expect(alertText(c)).toEqual(["Usage broke"]);
  expect(row(c, "notes")).toBeDefined();
  cleanup();

  const { c: d } = await page(() => refuse(500, "boom", "Skills broke"));
  expect(alertText(d)).toEqual(["Skills broke"]);
  expect(d.textContent).toContain("No requests are waiting.");
});

it("the_review_shows_the_raw_text_and_takes_focus", async () => {
  const { c } = await page([WAITING], {
    [`GET ${LIST}/r1`]: { ...WAITING, ...DETAIL },
  });
  await click(c, REVIEW);
  expect(texts(c)).toEqual([TEXT]);
  expect(c.querySelector("pre b")).toBeNull();
  const box = c.querySelector("pre")?.parentElement;
  expect(box?.tabIndex).toBe(0);
  expect(box?.getAttribute("aria-label")).toBe("Requested text of notes");
  expect(c.textContent).toContain(WAITING.sha256);
  expect(c.textContent).toContain(`${(1234).toLocaleString()} bytes`);
  expect(c.textContent).toContain(
    "Approving lets this text into every member's agent.",
  );
  expect(c.textContent).not.toContain("replaces");
  expect(c.querySelector("a[download]")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Review notes");
  expect(headings(c)).toEqual([
    "H1 Requests",
    "H2 Usage",
    "H3 Waiting",
    "H2 Skills",
    "H3 Waiting",
    "H3 Review notes",
    "H4 Requested text",
  ]);

  await click(c, "Close");
  expect(texts(c)).toEqual([]);
  expect(document.activeElement).toBe(button(c, REVIEW));
});

it("the_review_names_characters_that_do_not_show", async () => {
  const review = async (text: string) => {
    const { c } = await page([WAITING], {
      [`GET ${LIST}/r1`]: { ...WAITING, ...DETAIL, text },
    });
    await click(c, REVIEW);
    const said = [...c.querySelectorAll("p.warning")]
      .map((p) => p.textContent)
      .slice(1);
    cleanup();
    return said;
  };
  expect(await review("Plain\ttext, caf\u00e9 \u{1F600}.\r\n")).toEqual([]);
  // A zero-width space twice, a right-to-left override and a Unicode tag letter.
  expect(
    await review("One\n\u200Btwo\n\u202Ethree\u200B\nfour\u{E0041}\n"),
  ).toEqual([
    "4 characters in this text do not show below: U+200B (2, first on line 2), U+202E (1, first on line 3), U+E0041 (1, first on line 4). They can hide instructions from you, but not from an agent. U+FE0F and U+200D are normal in emoji.",
  ]);
  // Many different ones stay readable.
  const tags = Array.from({ length: 40 }, (_, i) =>
    String.fromCodePoint(0xe0041 + i),
  ).join("");
  expect((await review(tags))[0]).toContain("and 30 more kinds.");
});

it("a_replacement_shows_the_organizations_current_text", async () => {
  const { c } = await page([WAITING], {
    [`GET ${LIST}/r1`]: {
      ...WAITING,
      ...DETAIL,
      current: { text: "old text\n", sha256: "b".repeat(64) },
    },
  });
  await click(c, REVIEW);
  expect(c.textContent).toContain(
    "This replaces the organization's skill named notes.",
  );
  expect(texts(c)).toEqual([TEXT, "old text\n"]);
});

it("approve_confirms_posts_reloads_and_offers_the_file", async () => {
  const confirm = confirmWith(true);
  let status = "pending";
  const { c, calls } = await page(
    () =>
      Response.json({
        enabled: true,
        requests: [status === "pending" ? WAITING : APPROVED],
      }),
    {
      [`GET ${LIST}/r1`]: () => ({
        ...(status === "pending" ? WAITING : APPROVED),
        ...DETAIL,
      }),
      [`POST ${LIST}/r1/approve`]: () => {
        status = "approved";
        return noContent();
      },
    },
  );
  await click(c, REVIEW);
  await click(c, "Approve");
  expect(confirm).toHaveBeenCalledWith(
    "Approve notes from bea@x.test? This lets the text into every member's agent.",
  );
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    `${LIST}/r1/approve`,
  ]);
  expect(lists(calls)).toBe(2);
  expect(statusText(c)).toEqual(["Approved."]);
  expect(cells(row(c, "notes"))[2]).toBe("Approved, waiting to be published");
  expect(c.textContent).toContain(
    "Then commit this one, unchanged, as skills/notes/SKILL.md.",
  );
  expect(c.querySelector("a[download]")).not.toBeNull();
  expect(button(c, "Approve")).toBeUndefined();
  expect(document.activeElement?.textContent).toBe("Approved: notes");
});

it("the_download_is_the_exact_bytes", async () => {
  const { c } = await page([APPROVED], {
    [`GET ${LIST}/r1`]: { ...APPROVED, ...DETAIL },
  });
  await click(c, GET_FILE);
  const link = c.querySelector<HTMLAnchorElement>("a[download]");
  expect(link?.download).toBe("SKILL.md");
  expect(link?.href).toBe("blob:http://admin.test/1");
  const bytes = await new Promise<ArrayBuffer>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(blobs[0] as Blob);
  });
  const got = Buffer.from(bytes);
  expect(got.equals(Buffer.from(TEXT, "utf8"))).toBe(true);
  expect([...got.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  expect(got.subarray(-3).toString("latin1")).toBe("\r\n\n");
});

it("a_published_request_replaces_nothing_and_needs_no_commit", async () => {
  const published = { ...APPROVED, inOrg: "same" };
  const { c } = await page([published], {
    [`GET ${LIST}/r1`]: {
      ...published,
      ...DETAIL,
      current: { text: TEXT, sha256: APPROVED.sha256 },
    },
  });
  await click(c, GET_FILE);
  expect(c.textContent).toContain("This text is published.");
  expect(c.textContent).toContain("skills/notes/SKILL.md");
  expect(c.textContent).not.toContain("unchanged, as");
  expect(c.textContent).not.toContain("replaces");
});

it("without_a_repository_it_says_so", async () => {
  const { c } = await page([APPROVED], {
    [`GET ${LIST}/r1`]: { ...APPROVED, ...DETAIL, path: null },
  });
  await click(c, GET_FILE);
  expect(c.textContent).toContain("No skills repository is configured.");
  expect(c.textContent).not.toContain("unchanged, as");
});

it("a_cancelled_confirm_posts_nothing", async () => {
  confirmWith(false);
  const { c, calls } = await page([WAITING], {
    [`GET ${LIST}/r1`]: { ...WAITING, ...DETAIL },
  });
  await click(c, REVIEW);
  await click(c, "Approve");
  await click(c, "Decline");
  expect(writes(calls)).toEqual([]);
});

it("decline_closes_the_review_and_reloads", async () => {
  const confirm = confirmWith(true);
  const { c, calls } = await page([WAITING], {
    [`GET ${LIST}/r1`]: { ...WAITING, ...DETAIL },
    [`POST ${LIST}/r1/decline`]: noContent,
  });
  await click(c, REVIEW);
  await click(c, "Decline");
  expect(confirm).toHaveBeenCalledWith(
    "Decline notes from bea@x.test? It is not shared with everyone.",
  );
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    `${LIST}/r1/decline`,
  ]);
  expect(statusText(c)).toEqual(["Declined."]);
  expect(lists(calls)).toBe(2);
  expect(texts(c)).toEqual([]);
  // The row that opened the review leaves the list, so focus goes to the section.
  expect(document.activeElement?.textContent).toBe("Skills");
});

it("a_request_someone_else_reviewed_says_so_and_reloads", async () => {
  confirmWith(true);
  let first = true;
  const { c, calls } = await page([WAITING], {
    [`GET ${LIST}/r1`]: () => {
      const d = first ? WAITING : APPROVED;
      first = false;
      return Response.json({ ...d, ...DETAIL });
    },
    [`POST ${LIST}/r1/approve`]: () => refuse(409, "request_not_pending"),
  });
  await click(c, REVIEW);
  await click(c, "Approve");
  expect(alertText(c)).toEqual([
    "This request is no longer waiting. Someone may have reviewed it already.",
  ]);
  expect(statusText(c)).toEqual([]);
  expect(lists(calls)).toBe(2);
  expect(button(c, "Approve")).toBeUndefined();
  expect(c.querySelector("a[download]")).not.toBeNull();
});

it("a_withdrawn_request_says_so_and_reloads", async () => {
  confirmWith(true);
  const GONE =
    "This request is no longer here. The member may have withdrawn it.";
  let gone = false;
  const { c, calls } = await page([WAITING], {
    [`GET ${LIST}/r1`]: () =>
      gone
        ? refuse(404, "not_found")
        : Response.json({ ...WAITING, ...DETAIL }),
    [`POST ${LIST}/r1/approve`]: () => {
      gone = true;
      return refuse(404, "not_found");
    },
  });
  await click(c, REVIEW);
  await click(c, "Approve");
  expect(alertText(c)).toEqual([GONE]);
  expect(texts(c)).toEqual([]);
  expect(lists(calls)).toBe(2);

  await click(c, REVIEW);
  expect(alertText(c)).toEqual([GONE]);
  expect(lists(calls)).toBe(3);
  expect(document.activeElement?.textContent).toBe("Skills");
});

it("a_late_detail_never_replaces_a_newer_one", async () => {
  const slow = deferred();
  const { c } = await page([WAITING, OTHER], {
    [`GET ${LIST}/r1`]: () => slow.promise,
    [`GET ${LIST}/r2`]: { ...OTHER, ...DETAIL, text: "recipes text" },
  });
  await click(c, REVIEW);
  await click(c, "Review recipes from u3");
  expect(texts(c)).toEqual(["recipes text"]);
  await act(async () => slow.resolve(Response.json({ ...WAITING, ...DETAIL })));
  expect(texts(c)).toEqual(["recipes text"]);
});

it("a_late_list_never_replaces_a_newer_one", async () => {
  confirmWith(true);
  const slow = deferred();
  const answers = [
    () => Response.json({ enabled: true, requests: [WAITING, OTHER] }),
    () => slow.promise,
    () => Response.json({ enabled: true, requests: [OTHER] }),
  ];
  const { c } = await page(() => answers.shift()?.(), {
    // Two failed opens start two reloads.
    [`GET ${LIST}/r1`]: () => refuse(404, "not_found"),
  });
  await click(c, REVIEW);
  await click(c, REVIEW);
  expect(row(c, "notes")).toBeUndefined();
  await act(async () =>
    slow.resolve(Response.json({ enabled: true, requests: [WAITING] })),
  );
  expect(row(c, "notes")).toBeUndefined();
  expect(row(c, "recipes")).toBeDefined();
});
