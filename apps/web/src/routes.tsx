import type { ReactElement } from "react";
import { Navigate, NavLink, type RouteObject } from "react-router";
import { Audit } from "./pages/Audit";
import { Automations } from "./pages/Automations";
import { Keys } from "./pages/Keys";
import { McpGrants } from "./pages/McpGrants";
import { Crashed, NotFound } from "./pages/NotFound";
import { OrgConfig } from "./pages/OrgConfig";
import { Requests } from "./pages/Requests";
import { Shell } from "./pages/Shell";
import { Upstream } from "./pages/Upstream";
import { Usage } from "./pages/Usage";
import { Users } from "./pages/Users";
import { Workspaces } from "./pages/Workspaces";

const PAGES = [
  ["/admin/users", "Users & Groups"],
  ["/admin/keys", "Model keys & Budgets"],
  ["/admin/usage", "Usage"],
  ["/admin/requests", "Requests"],
  ["/admin/mcp", "MCP Grants"],
  ["/admin/upstream", "Upstream connections"],
  ["/admin/workspaces", "Workspaces"],
  ["/admin/automations", "Automations"],
  ["/admin/org-config", "Org config"],
  ["/admin/audit", "Audit"],
] as const;

const REAL: Record<(typeof PAGES)[number][0], ReactElement> = {
  "/admin/users": <Users />,
  "/admin/keys": <Keys />,
  "/admin/usage": <Usage />,
  "/admin/requests": <Requests />,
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

/** Every page sits inside the shell, so an unknown address keeps the navigation. */
export const routes: RouteObject[] = [
  {
    element: <Shell nav={ADMIN_NAV} pages={PAGES} />,
    // Without this a page that throws shows React Router's own page, stack and all, and loses the navigation.
    errorElement: <Crashed />,
    children: [
      { path: "/admin", element: <Navigate to="/admin/users" replace /> },
      ...PAGES.map(([path]) => ({ path, element: REAL[path] })),
      { path: "*", element: <NotFound /> },
    ],
  },
];
