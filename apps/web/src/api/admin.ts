import { useEffect, useRef } from "react";
import { ApiError } from "./client";

/** The page's own text for a known error code, else the error's message. */
export const errorText = (e: unknown, table: Record<string, string>): string =>
  (e instanceof ApiError && table[e.code]) ||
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
