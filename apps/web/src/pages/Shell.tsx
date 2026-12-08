// Copied from AI-OS-MultiUser apps/web/src/pages/Shell.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import type { ReactNode } from "react";
import { NavLink, Outlet } from "react-router";

// new code: the nav is a slot, so P6 adds its pages without changing the frame.
const DEFAULT_NAV = (
  <li>
    <NavLink to="/admin" end>
      Dashboard
    </NavLink>
  </li>
);

/** The navigation frame for the admin portal. `nav` is the list items of the main navigation. */
export function Shell({ nav = DEFAULT_NAV }: { nav?: ReactNode }) {
  return (
    <>
      <header className="top">
        <nav aria-label="Main">
          <ul>{nav}</ul>
        </nav>
      </header>
      <Outlet />
    </>
  );
}

// new code: an empty placeholder until P6 adds the dashboard.
export function Home() {
  return (
    <main className="wide">
      <h1>Dashboard</h1>
    </main>
  );
}
