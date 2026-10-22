import type { ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

// A renderer can return a report instead of source without changing the language.
pdq.setRenderer(({ ast, ir, diagnostics }) => {
  const calls: { target: string; address: string; argumentCount: number }[] =
    [];
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      calls.push({
        target: call.callee ? "indirect" : call.func,
        address: `0x${call.addrRange[0].toString(16)}`,
        argumentCount: call.args.length,
      });
    },
  });
  return {
    code: JSON.stringify(
      {
        function: ast.name,
        address: `0x${ir.addr.toString(16)}`,
        calls,
        diagnostics,
      },
      null,
      2,
    ),
    format: "json",
  };
});
