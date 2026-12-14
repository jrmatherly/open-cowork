import { createContext, useContext } from "react";

/** `GET /api/admin/me`. */
export type AdminMe = {
  user: { id: string; email: string; name: string | null };
  isAdmin: true;
  groups: string[];
};

export const MeContext = createContext<AdminMe | null>(null);

/** The signed-in admin. Only pages inside the Shell may call it. */
export function useMe(): AdminMe {
  const me = useContext(MeContext);
  if (me === null) throw new Error("useMe outside the Shell");
  return me;
}

/** The organization sign-in, returning to `next`. */
export const signInUrl = (next: string) =>
  `/auth/sign-in?next=${encodeURIComponent(next)}`;

// An object, so a test can spy on the navigation instead of leaving jsdom.
export const nav = {
  signIn(next: string): void {
    window.location.assign(signInUrl(next));
  },
};
