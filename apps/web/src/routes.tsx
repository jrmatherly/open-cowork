import { Navigate, NavLink, type RouteObject } from "react-router";
import { Crashed, NotFound } from "./pages/NotFound";
import { Shell } from "./pages/Shell";
import { Users } from "./pages/Users";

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
    element: <Shell nav={ADMIN_NAV} />,
    // Without this a page that throws shows React Router's own page, stack and all, and loses the navigation.
    errorElement: <Crashed />,
    children: [
      { path: "/admin", element: <Navigate to="/admin/users" replace /> },
      { path: "/admin/users", element: <Users /> },
      ...PAGES.slice(1).map(([path, label]) => ({
        path,
        element: <Stub title={label} />,
      })),
      { path: "*", element: <NotFound /> },
    ],
  },
];
