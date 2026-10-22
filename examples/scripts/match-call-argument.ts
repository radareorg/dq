import type { ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

// Edit these literals and rebuild. Numeric and string values are distinct.
const query: { function: string; secondArgument: string | number } = {
  function: "X",
  secondArgument: 7,
};

pdq.setRenderer(({ ast }) => {
  const matches: { address: string; target: string }[] = [];
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      const argument = call.args[1];
      if (
        !call.callee && call.func === query.function &&
        argument instanceof pdq.ast.ConstExpr &&
        argument.value === query.secondArgument
      ) {
        matches.push({
          address: `0x${call.addrRange[0].toString(16)}`,
          target: call.func,
        });
      }
    },
  });
  return {
    code: JSON.stringify({ function: ast.name, query, matches }, null, 2),
    format: "json",
  };
});
