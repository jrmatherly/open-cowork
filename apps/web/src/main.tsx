// Copied from AI-OS-MultiUser apps/web/src/main.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
// new code: the route table lives in routes.tsx so tests render the real one.
import { routes } from "./routes";
import "./styles.css";

const router = createBrowserRouter(routes);

const root = document.getElementById("root");
if (root === null) throw new Error("no #root element");
createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
