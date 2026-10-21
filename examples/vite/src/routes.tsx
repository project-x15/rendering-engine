import type { RequestContext } from "@project-x15/rendering-engine";
import { Home, Show } from "./components.js";

export const routes = [
  {
    path: "/",
    component: Home,
    ssr: false,
    getData: (ctx: RequestContext) => ({
      route: "home",
      mode: ctx.mode,
      theme: String(ctx.config.theme ?? "light"),
    }),
  },
  {
    path: "/show/:id",
    component: Show,
    validateParams: (params: Record<string, string>) => /^\d+$/.test(params.id),
    getData: (ctx: RequestContext) => ({
      route: "show",
      id: ctx.params.id,
      title: "Show " + ctx.params.id,
      theme: String(ctx.config.theme ?? "light"),
    }),
  },
];
