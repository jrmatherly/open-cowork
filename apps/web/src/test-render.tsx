// Copied from AI-OS-MultiUser apps/web/src/assistant/test-render.tsx @ ff1417a8 (verbatim).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Renders `node` into a fresh element in the document, with every effect flushed. */
export function renderInto(node: ReactNode): {
  container: HTMLElement;
  unmount(): void;
} {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(node));
  return {
    container,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}
