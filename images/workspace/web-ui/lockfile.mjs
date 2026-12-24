// Usage: node lockfile.mjs <openwork checkout>. Points apps/app's two enterprise links at our replacements.
import { readFileSync, writeFileSync } from "node:fs";

const path = `${process.argv[2]}/pnpm-lock.yaml`;
const lock = readFileSync(path, "utf8");
// Only the apps/app importer, which ends at the next importer: others link the same packages.
const heading = "\n  apps/app:\n";
const start = lock.indexOf(heading) + heading.length;
if (start < heading.length) throw new Error("web-ui: no apps/app importer in the lockfile");
const end = start + lock.slice(start).search(/^ {0,2}\S/m);
let app = lock.slice(start, end);
for (const name of ["organization-settings", "telemetry-contracts"]) {
  const link = new RegExp(`('@openwork-ee/${name}':\\n\\s+specifier: workspace:\\*\\n\\s+version: )link:\\S+`);
  if (!link.test(app)) throw new Error(`web-ui: no lockfile link for ${name}`);
  app = app.replace(link, `$1link:../../packages/ocw-${name}`);
}
writeFileSync(path, lock.slice(0, start) + app + lock.slice(end));
