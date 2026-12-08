import type { RouteObject } from "react-router";
import { Crashed, NotFound } from "./pages/NotFound";
import { Home, Shell } from "./pages/Shell";

/** Every page sits inside the shell, so an unknown address keeps the navigation. */
export const routes: RouteObject[] = [
  {
    element: <Shell />,
    // Without this a page that throws shows React Router's own page, stack and all, and loses the navigation.
    errorElement: <Crashed />,
    children: [
      { path: "/admin", element: <Home /> },
      { path: "*", element: <NotFound /> },
    ],
  },
];
