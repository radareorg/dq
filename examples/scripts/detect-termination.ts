import type { ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

// Report direct termination calls while retaining the ordinary source output.
const findings: { name: string; address: string; status: string }[] = [];
pdq.on("beforeRender", ({ ast }) => {
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      if (!call.callee && /^(?:exit|_exit|abort)$/.test(call.func)) {
        const status = call.args[0];
        findings.push({
          name: call.func,
          address: `0x${call.addrRange[0].toString(16)}`,
          status: !status
            ? ""
            : status instanceof pdq.ast.ConstExpr
            ? String(status.value)
            : "dynamic",
        });
      }
    },
  });
});
pdq.setRenderer(({ renderDefault }) => ({
  code:
    findings.map((call) =>
      `/* termination: ${call.name}(${call.status}) at ${call.address} */`
    ).join("\n") + "\n" + renderDefault(),
  format: "source",
}));
