import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { recoverPackedWords } from "../src/passes/PackedWords.ts";
import type { Radare2Interface } from "../src/r2/RadareInterface.ts";

function check(ops: string[][], expected: boolean, host = {}) {
  const ir = new IRFunction("packed", 0);
  const b = ir.createBlock(0);
  for (
    const [index, [m, ...args]] of [...ops, ["movd", "eax", "xmm1"], ["ret"]]
      .entries()
  ) {
    const i = new IRInstruction(
      index,
      index + 1,
      m === "ret" ? IROpcode.Ret : IROpcode.Assign,
      [],
      undefined,
      undefined,
      m,
    );
    i.opex = { operands: args.map((value) => ({ type: "reg", value })) };
    b.addInstruction(i);
  }
  const fn = new FunctionNode([0, b.endAddr], "packed", {
    name: "packed",
    parameters: [],
    returnType: TypeInfo.integer(32, false),
  }, new BlockNode([0, b.endAddr]));
  const recovered = recoverPackedWords(
    fn,
    ir,
    [],
    false,
    host as Radare2Interface,
  );
  if (recovered !== expected || !expected && fn.body.statements.length) {
    throw Error("unexpected packed lift " + fn);
  }
}
const zero = ["pxor", "xmm1", "xmm1"];
check([zero], true);
check([], false);
check([zero, ["paddd", "xmm1", "xmm0"]], false);
check([zero, ["unknown", "xmm1"]], false);
check([zero], false, { getByteOrder: () => "big" });
check([zero], false, {
  getFunctionSignature: () => ({ reflowExactSignature: true }),
});
