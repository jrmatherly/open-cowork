// Copied from different-ai/openwork apps/app/src/app/lib/openwork-links.ts @ cd51d80 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs.
// Local stubs for the source's `./den` imports:
// - normalizeDenBaseUrl: the den.ts copy in ./den-parsers.ts.
// - DEFAULT_DEN_BASE_URL: a placeholder; the client sets it at build time.
import { normalizeDenBaseUrl } from "./den-parsers.js";

// new code: stub for the build-time default; used only when a link carries no valid denBaseUrl.
const DEFAULT_DEN_BASE_URL = "https://den.example.test";

export type DenAuthDeepLink = {
  grant: string;
  denBaseUrl: string;
};

function isSupportedDeepLinkProtocol(protocol: string): boolean {
  const normalized = protocol.toLowerCase();
  return normalized === "openwork:"
    || normalized === "openwork-dev:"
    || normalized === "https:"
    || normalized === "http:";
}

export function parseDenAuthDeepLink(rawUrl: string): DenAuthDeepLink | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const protocol = url.protocol.toLowerCase();
  if (!isSupportedDeepLinkProtocol(protocol)) {
    return null;
  }

  const routeHost = url.hostname.toLowerCase();
  const routePath = url.pathname.replace(/^\/+/, "").toLowerCase();
  const routeSegments = routePath.split("/").filter(Boolean);
  const routeTail = routeSegments[routeSegments.length - 1] ?? "";
  if (routeHost !== "den-auth" && routePath !== "den-auth" && routeTail !== "den-auth") {
    return null;
  }

  const grant = url.searchParams.get("grant")?.trim() ?? "";
  const denBaseUrl = normalizeDenBaseUrl(url.searchParams.get("denBaseUrl")?.trim() ?? "") ?? DEFAULT_DEN_BASE_URL;
  if (!grant) {
    return null;
  }

  return {
    grant,
    denBaseUrl,
  };
}
