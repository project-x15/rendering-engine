import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts", "./src/durable-object.ts", "./src/client-router.ts"],
  format: "esm",
  dts: true,
  clean: true,
  minify: true,
});
