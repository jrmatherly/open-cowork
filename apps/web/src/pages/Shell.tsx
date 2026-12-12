// Copied from AI-OS-MultiUser apps/web/src/pages/Shell.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type ReactNode, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { ApiError, api } from "../api/client";
import { type AdminMe, MeContext, nav as navigate } from "../api/me";

// new code: the states of the /api/admin/me check.
const SIGN_IN_AT = "ocw-admin-sign-in-at";
const SIGN_IN_RETRY_MS = 60_000;
const SIGN_IN_FAILED =
  "Sign-in did not complete. Reload the page to try again.";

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
      (me) => {
        if (!live) return;
        sessionStorage.removeItem(SIGN_IN_AT);
        setState({ kind: "ok", me });
      },
      (e: unknown) => {
        if (!live) return;
        if (
          e instanceof ApiError &&
          e.status === 401 &&
          e.code !== "session_revoked"
        ) {
          // A 401 again within a minute of sign-in means the session did not stick; stop rather than loop.
          const last = Number(sessionStorage.getItem(SIGN_IN_AT));
          if (Date.now() - last > SIGN_IN_RETRY_MS) {
            sessionStorage.setItem(SIGN_IN_AT, String(Date.now()));
            navigate.signIn(location.pathname);
            return;
          }
          sessionStorage.removeItem(SIGN_IN_AT);
          setState({ kind: "refused", message: SIGN_IN_FAILED });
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
    return (
      <main className="narrow">
        <p role="status">Loading</p>
      </main>
    );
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
        {/* new code: the product name above the navigation. */}
        <p className="brand">Open CoWork admin</p>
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
  return e instanceof Error && e.message !== ""
    ? e.message
    : "The admin portal could not load";
}
