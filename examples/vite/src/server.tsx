import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { createServerApp } from "@project-x15/vite/runtime";
import { routes } from "./routes.js";

export default createServerApp({
  routes,
  title: "X15 Vite example",
  configLoader: async () => ({
    theme: "dark",
    mode: "ssr",
  }),
  assetsRoot: fileURLToPath(new URL("../", import.meta.url)),
  serveStatic,
  dev: true,
});
