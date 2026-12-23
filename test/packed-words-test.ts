import { x86Packed } from "../src/semantics/Packed.ts";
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
    const operands = args.map((value) => ({
      type: "reg",
      value,
      size: value.startsWith("xmm") ? 16 : 4,
    }));
    i.opex = { operands };
    i.packed = x86Packed(m, operands, i.endAddr);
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

// A pair of Q stores allocates 32 bytes. Reject an incorrect mask, a
// shifted index without word scaling, and an unbalanced epilogue.
import { packedFrame } from "../src/passes/PackedFrame.ts";
import type { DecodedOperand } from "../src/r2/RadareInterface.ts";
function frame(mask: number, scale: number, size: number) {
  const ir = new IRFunction("bounded", 0), b = ir.createBlock(0);
  function emit(m: string, ...operands: DecodedOperand[]) {
    const at = b.instructions.length;
    const i = new IRInstruction(
      at,
      at + 1,
      IROpcode.Assign,
      [],
      undefined,
      undefined,
      m,
    );
    i.opex = { operands };
    b.addInstruction(i);
    return i;
  }
  const reg = (value: string) => ({ type: "reg", value }),
    imm = (value: number) => ({ type: "imm", value });
  emit("stp", reg("q1"), reg("q0"), { type: "mem", base: "sp", disp: -32 })
    .disasm = "stp q1, q0, [sp, -32]!";
  emit("mov", reg("x2"), reg("sp"));
  emit("and", reg("w3"), reg("w0"), imm(mask));
  emit("str", reg("w1"), {
    type: "mem",
    base: "x2",
    index: "w3",
    shift: { type: "lsl", value: scale },
  });
  emit("add", reg("sp"), reg("sp"), imm(size));
  return packedFrame(ir, true);
}
if (
  frame(7, 2, 32)?.length !== 8 || frame(15, 2, 32) || frame(7, 3, 32) ||
  frame(7, 2, 16)
) throw Error("incorrect packed array bound");
