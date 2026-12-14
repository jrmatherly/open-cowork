import type { ReactElement } from "react";
import { Navigate, NavLink, type RouteObject } from "react-router";
import { Audit } from "./pages/Audit";
import { Automations } from "./pages/Automations";
import { Keys } from "./pages/Keys";
import { McpGrants } from "./pages/McpGrants";
import { Crashed, NotFound } from "./pages/NotFound";
import { OrgConfig } from "./pages/OrgConfig";
import { Shell } from "./pages/Shell";
import { Upstream } from "./pages/Upstream";
import { Usage } from "./pages/Usage";
import { Users } from "./pages/Users";
import { Workspaces } from "./pages/Workspaces";

const PAGES = [
  ["/admin/users", "Users & Groups"],
  ["/admin/keys", "Model keys & Budgets"],
  ["/admin/usage", "Usage"],
  ["/admin/mcp", "MCP Grants"],
  ["/admin/upstream", "Upstream connections"],
  ["/admin/workspaces", "Workspaces"],
  ["/admin/automations", "Automations"],
  ["/admin/org-config", "Org config"],
  ["/admin/audit", "Audit"],
] as const;

const REAL: Partial<Record<(typeof PAGES)[number][0], ReactElement>> = {
  "/admin/users": <Users />,
  "/admin/keys": <Keys />,
  "/admin/usage": <Usage />,
  "/admin/mcp": <McpGrants />,
  "/admin/upstream": <Upstream />,
  "/admin/workspaces": <Workspaces />,
  "/admin/automations": <Automations />,
  "/admin/org-config": <OrgConfig />,
  "/admin/audit": <Audit />,
};

export const ADMIN_NAV = PAGES.map(([path, label]) => (
  <li key={path}>
    <NavLink to={path}>{label}</NavLink>
  </li>
));

// shortcut: each page is a heading until its own P6 task replaces it.
function Stub({ title }: { title: string }) {
  return (
    <main className="wide">
      <h1>{title}</h1>
    </main>
  );
}

/** Every page sits inside the shell, so an unknown address keeps the navigation. */
export const routes: RouteObject[] = [
  {
    element: <Shell nav={ADMIN_NAV} pages={PAGES} />,
    // Without this a page that throws shows React Router's own page, stack and all, and loses the navigation.
    errorElement: <Crashed />,
    children: [
      { path: "/admin", element: <Navigate to="/admin/users" replace /> },
      ...PAGES.map(([path, label]) => ({
        path,
        element: REAL[path] ?? <Stub title={label} />,
      })),
      { path: "*", element: <NotFound /> },
    ],
  },
];
