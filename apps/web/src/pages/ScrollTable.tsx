import type { ReactNode } from "react";

/** A table in its own scroll box, so a wide table never scrolls the page. The box
    takes focus because a keyboard user can't scroll it otherwise (WCAG 2.1.1). */
export function ScrollTable({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box must be focusable to be scrolled by keyboard
    <section className="table-scroll" aria-label={label} tabIndex={0}>
      <table aria-label={label}>{children}</table>
    </section>
  );
}
