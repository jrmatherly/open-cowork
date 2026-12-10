/** `/cli/reveal.js`: the CSP allows no inline script, so `/cli`'s button is wired here. Text only, never HTML. */
export const REVEAL_JS = `"use strict";
const FAILED = "The key could not be shown. Try again.";
document.getElementById("reveal").addEventListener("click", async () => {
  const out = document.getElementById("key");
  try {
    const res = await fetch("/cli/reveal", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) out.textContent = typeof body.key === "string" ? body.key : FAILED;
    else if (res.status === 401) out.textContent = "Sign in again";
    else if (body.error === "budget_not_configured" || body.error === "models_not_configured")
      out.textContent = "Models are not turned on yet";
    else out.textContent = FAILED;
  } catch {
    out.textContent = FAILED;
  }
});
`;
