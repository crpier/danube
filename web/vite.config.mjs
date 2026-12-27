import { defineConfig } from "vite"
import solid from "@solidjs/vite-plugin"

export default defineConfig(({ mode }) => {
  const controller = mode === "controller"
  const local = mode === "development-local"
  const inspection = mode === "inspection"
  return {
    plugins: [
      solid(),
      {
        name: "isolate-scenarios",
        transformIndexHtml: {
          order: "pre",
          handler(html) {
            if (inspection) return html.replace("/scenario/main.tsx", "/src/check.tsx")
            if (local) return html.replace("/scenario/main.tsx", "/src/local.tsx")
            return controller ? html.replace("/scenario/main.tsx", "/src/controller.tsx") : html
          },
        },
        transform(source, id) {
          if (!local && /\/src\/local[.-]/.test(id)) this.error("Unexpected local controller adapter")
          if (!inspection && /\/src\/check[.-]/.test(id)) this.error("Unexpected inspection client")
          if (inspection && /\/src\/(http|controller)\.tsx?$/.test(id))
            this.error("Unexpected controller adapter")
          if (!controller && !local && !inspection && /\/src\/(http|controller|wire)\.tsx?$/.test(id))
            this.error("Unexpected live transport in scenario")
          if (
            (controller || local || inspection) &&
            /\/(scenario|examples|design|checks)\//.test(id) &&
            !id.includes("/node_modules/")
          )
            this.error("Unexpected development module in controller package")
          // Zod's jitless setting disables evaluation at runtime. Also remove the
          // dormant constructor aliases in our pinned browser dependency.
          if (/\/node_modules\/zod\/v4\/core\/(util|compile|doc)\.js$/.test(id))
            return source.replaceAll(
              "const F = Function;",
              'const F = function(){throw Error("JIT disabled")};',
            )
        },
        resolveId(id, importer) {
          if (importer?.includes("/web/src/") && /(?:scenario|examples|design)\//.test(id))
            this.error("The client cannot import the scenario driver or examples.")
        },
      },
    ],
    server: { fs: { allow: [".", "../examples/clients", "../examples/approvals.json"] } },
    preview: {
      headers: {
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; connect-src 'none'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      },
    },
    build: {
      outDir: inspection
        ? "dist/inspection"
        : local
          ? "dist/local"
          : controller
            ? "dist/controller"
            : "dist/scenario",
      sourcemap: false,
      ...((local || inspection) && {
        rolldownOptions: {
          output: { entryFileNames: "assets/index.js", assetFileNames: "assets/[name][extname]" },
        },
      }),
    },
  }
})
