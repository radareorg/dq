import type { ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

const [name = "X", value = "7", mode] = pdq.args;
if (pdq.args.length > 3 || (mode !== undefined && mode !== "string")) {
  throw Error("Expected -- function value [string]");
}
const query = {
  function: name,
  secondArgument: mode !== "string" && /^-?[0-9]+$/.test(value)
    ? Number(value)
    : value,
};

pdq.setRenderer(({ ast }) => {
  const matches: { address: string; target: string }[] = [];
  for (const call of pdq.query.calls(ast, query.function)) {
    const argument = call.args[1];
    if (
      argument instanceof pdq.ast.ConstExpr &&
      argument.value === query.secondArgument
    ) {
      matches.push({
        address: `0x${call.addrRange[0].toString(16)}`,
        target: call.func,
      });
    }
  }
  return {
    code: JSON.stringify({ function: ast.name, query, matches }, null, 2),
    format: "json",
  };
});
