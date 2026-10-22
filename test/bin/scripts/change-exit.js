/// <reference path="../../../src/api/global.d.ts" />
pdq.on("ast", ({ ast }) => {
  pdq.ast.visitAst(ast, {
    visitCall(call) {
      if (call.func === "exit") {
        call.args[0] = new pdq.ast.ConstExpr(call.addrRange, 7);
      }
    },
  });
});
