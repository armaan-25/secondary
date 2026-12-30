import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig } from "tsup";

const bundled = ["commander", "zod"];
const require = createRequire(import.meta.url);
const licenses = bundled.map(name => readFileSync(join(dirname(require.resolve(name)), "LICENSE"), "utf8"));

export default defineConfig({
  entry: ["src/index.ts", "src/producer.ts"],
  splitting: false,
  format: ["esm"],
  noExternal: [/^@secondary\//, ...bundled],
  minify: true,
  keepNames: true,
  removeNodeProtocol: false,
  clean: true,
  banner: { js: "#!/usr/bin/env node" },
  footer: { js: `/*\n${licenses.join("\n")}*/` },
});
