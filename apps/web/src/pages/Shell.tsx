// Copied from AI-OS-MultiUser apps/web/src/pages/Shell.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type ReactNode, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { ApiError, api } from "../api/client";
import { type AdminMe, MeContext, nav as navigate } from "../api/me";

// new code: the states of the /api/admin/me check.
type MeState =
  | { kind: "loading" }
  | { kind: "ok"; me: AdminMe }
  | { kind: "refused"; message: string };

/** The navigation frame for the admin portal. `nav` is the list items of the main navigation. */
export function Shell({ nav }: { nav: ReactNode }) {
  // new code: admin rights are re-checked on every navigation, so a removed admin's open tab stops working.
  const location = useLocation();
  const [state, setState] = useState<MeState>({ kind: "loading" });
  // biome-ignore lint/correctness/useExhaustiveDependencies: location.key is the trigger; the pathname is read only for sign-in.
  useEffect(() => {
    let live = true;
    api<AdminMe>("/api/admin/me").then(
      (me) => live && setState({ kind: "ok", me }),
      (e: unknown) => {
        if (!live) return;
        if (
          e instanceof ApiError &&
          e.status === 401 &&
          e.code !== "session_revoked"
        ) {
          navigate.signIn(location.pathname);
          return;
        }
        // A blip on a later navigation keeps the page; only the server's refusals end it.
        const refused =
          e instanceof ApiError && (e.status === 401 || e.status === 403);
        setState((s) =>
          s.kind === "ok" && !refused
            ? s
            : { kind: "refused", message: refusal(e) },
        );
      },
    );
    return () => {
      live = false;
    };
  }, [location.key]);

  if (state.kind === "loading") {
    return <p role="status">Loading</p>;
  }
  if (state.kind === "refused") {
    return (
      <main className="narrow">
        <p role="alert">{state.message}</p>
      </main>
    );
  }
  return (
    <MeContext value={state.me}>
      <header className="top">
        <nav aria-label="Main">
          <ul>{nav}</ul>
        </nav>
      </header>
      <Outlet />
    </MeContext>
  );
}

// new code
function refusal(e: unknown): string {
  if (e instanceof ApiError && e.code === "session_revoked")
    return "Your access has ended";
  if (e instanceof ApiError && e.status === 403 && e.code === "forbidden")
    return "You are no longer an admin";
  return e instanceof Error ? e.message : "The admin portal could not load";
}
