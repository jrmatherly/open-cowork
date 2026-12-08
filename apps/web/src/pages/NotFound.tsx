// Copied from AI-OS-MultiUser apps/web/src/pages/NotFound.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { Link } from "react-router";

export function NotFound() {
  return (
    <main className="narrow">
      <h1>Not found</h1>
      <p>There is nothing at this address.</p>
      <Link to="/admin">Go to the start page</Link>
    </main>
  );
}

export function Crashed() {
  return (
    <main className="narrow">
      <h1>Something went wrong</h1>
      <p role="alert">This page could not be shown.</p>
      <a href="/admin/">Go to the start page</a>
    </main>
  );
}
