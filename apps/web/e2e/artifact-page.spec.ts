import { artifactPage } from "@open-cowork/server/testing/e2e";
import { expect, test } from "@playwright/test";

const DATA = {
  body: `<img id="img" src="x" onerror="console.log('INJECTED image')">
<iframe id="frame" srcdoc="<script>console.log('INJECTED frame')</script>"></iframe>`,
};

// The listeners say when the browser has handled each injected element.
const PAGE = `<div id="out"></div>
<script>
console.log("page script");
document.getElementById("out").innerHTML = window.openworkData.body;
document.getElementById("img").addEventListener("error", () => console.log("image done"));
document.getElementById("frame").addEventListener("load", () => console.log("frame done"));
</script>
<script type="module">console.log("module script")</script>`;

test("an artifact runs its own scripts and none from its data", async ({
  page,
}) => {
  const logged: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "log") logged.push(m.text());
  });
  await page.setContent('<iframe sandbox="allow-scripts"></iframe>');
  await page.locator("iframe").evaluate(
    (frame, html) => {
      (frame as HTMLIFrameElement).srcdoc = html;
    },
    artifactPage(PAGE, DATA),
  );
  await expect
    .poll(() => logged.filter((l) => !l.startsWith("INJECTED")).sort())
    .toEqual(["frame done", "image done", "module script", "page script"]);
  expect(logged.filter((l) => l.startsWith("INJECTED"))).toEqual([]);
});
