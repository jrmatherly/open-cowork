import { useEffect, useRef } from "react";
import { ApiError } from "./client";

/** Text for codes any page can meet; a page's own table overrides an entry. */
export const DEFAULT_TEXT: Record<string, string> = {
  models_not_configured: "Models are not configured on this server",
  upstream_unavailable: "The service is not answering",
  not_found: "Not found. It may have been removed; reload the page.",
};

/** The page's own text for a known error code, then the default, else the error's message. */
export const errorText = (
  e: unknown,
  table: Record<string, string> = {},
): string =>
  (e instanceof ApiError && (table[e.code] || DEFAULT_TEXT[e.code])) ||
  (e instanceof Error && e.message !== "" ? e.message : "The request failed");

/** Focus follows the editor: into its heading on open, back to the opening control on close. */
export function useEditorFocus<T>(editing: T | null) {
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (editing !== null) {
      heading.current?.focus();
    } else {
      opener.current?.focus();
      opener.current = null;
    }
  }, [editing]);
  return { heading, opener };
}

/** A server timestamp in the viewer's locale and zone, or "—" for none. */
export const when = (iso: string | null) =>
  iso === null
    ? "—"
    : new Date(iso).toLocaleString(undefined, { timeZoneName: "short" });
