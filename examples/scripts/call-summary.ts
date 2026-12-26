import type { ScriptAPI } from "../../src/api/index.ts";
declare const pdq: ScriptAPI;

// Keep only counts. Each completed function's AST can be released.
const counts = new Map<string, number>();
pdq.on("beforeRender", ({ ast }) => {
  for (const call of pdq.query.calls(ast, pdq.args[0])) {
    const name = call.callee ? "<indirect>" : call.func;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
});
pdq.setSummary(({ count }) =>
  JSON.stringify({ functions: count, calls: Object.fromEntries(counts) })
);
