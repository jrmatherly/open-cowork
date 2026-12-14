// Copied from AI-OS-MultiUser apps/web/src/pages/Shell.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { ApiError, api, post } from "../api/client";
import { type AdminMe, MeContext, nav as navigate, signInUrl } from "../api/me";

// new code: the states of the /api/admin/me check.
const SIGN_IN_AT = "ocw-admin-sign-in-at";
const SIGN_IN_RETRY_MS = 60_000;
const SIGN_IN_FAILED =
  "Sign-in did not complete. Reload the page to try again.";
const PRODUCT = "Open CoWork admin";

type MeState =
  | { kind: "loading" }
  | { kind: "ok"; me: AdminMe }
  | { kind: "refused"; message: string }
  | { kind: "signedOut" };

/**
 * The navigation frame for the admin portal. `nav` is the list items of the
 * main navigation; `pages` names each path for the document title.
 */
export function Shell({
  nav,
  pages,
}: {
  nav: ReactNode;
  pages: readonly (readonly [path: string, label: string])[];
}) {
  // new code: admin rights are re-checked on every navigation, so a removed admin's open tab stops working.
  const location = useLocation();
  const [state, setState] = useState<MeState>({ kind: "loading" });
  const [signOutFailed, setSignOutFailed] = useState(false);
  // new code: a ref, so Back or Forward after sign-out cannot sign the admin back in.
  const signedOut = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const signedOutMessage = useRef<HTMLParagraphElement>(null);
  // new code: the signed-out page takes focus and the plain title.
  useEffect(() => {
    if (state.kind !== "signedOut") return;
    document.title = PRODUCT;
    signedOutMessage.current?.focus();
  }, [state.kind]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: location.key is the trigger; the pathname is read only for the title and sign-in.
  useEffect(() => {
    if (signedOut.current) return;
    // new code: the page's label in the tab title.
    const label = pages.find(([path]) => path === location.pathname)?.[1];
    document.title = label === undefined ? PRODUCT : `${label} · ${PRODUCT}`;
    let live = true;
    api<AdminMe>("/api/admin/me").then(
      (me) => {
        if (!live || signedOut.current) return;
        sessionStorage.removeItem(SIGN_IN_AT);
        setState({ kind: "ok", me });
      },
      (e: unknown) => {
        if (!live || signedOut.current) return;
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
  // new code: no redirect, since the organization's own sign-in would sign the admin straight back in.
  if (state.kind === "signedOut") {
    return (
      <main className="narrow">
        <h1>Signed out</h1>
        <p role="status" tabIndex={-1} ref={signedOutMessage}>
          You are signed out of {PRODUCT}. Your organization sign-in may still
          be active, so signing in again can be immediate.
        </p>
        <a href={signInUrl(location.pathname)}>Sign in</a>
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
      {/* new code: the skip link, the signed-in admin and sign-out. */}
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="top">
        {/* new code: the product name above the navigation. */}
        <p className="brand">{PRODUCT}</p>
        <nav aria-label="Main">
          <ul>{nav}</ul>
        </nav>
        <div className="account">
          <p>Signed in as {state.me.user.email}</p>
          <button
            type="button"
            disabled={signingOut}
            onClick={() => {
              setSignOutFailed(false);
              setSigningOut(true);
              post("/api/auth/sign-out", {}).then(
                () => {
                  signedOut.current = true;
                  setState({ kind: "signedOut" });
                },
                () => {
                  setSigningOut(false);
                  setSignOutFailed(true);
                },
              );
            }}
          >
            Sign out
          </button>
          {signOutFailed && <p role="alert">Could not sign out. Try again.</p>}
        </div>
      </header>
      {/* A div, so each page's own main stays the only main landmark. */}
      <div id="main" tabIndex={-1}>
        <Outlet />
      </div>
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
