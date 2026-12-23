import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  type ExprNode,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import {
  CCodeGenerator,
  CSourceContext,
} from "../src/codegen/CCodeGenerator.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { MemoryInitializationPass } from "../src/passes/MemoryInitializationPass.ts";
import { recoverBpfUnalignedLoads } from "../src/semantics/Bpf.ts";
const r: [number, number] = [0, 8],
  u8 = TypeInfo.integer(8, false),
  ptr = TypeInfo.pointer(u8, 64);
const num = (n: number) => new ConstExpr(r, n);
const mem = (offset: number, base = "p") =>
  new MemExpr(
    r,
    new BinaryExpr(r, Op.Add, new VarRefExpr(r, base, ptr), num(offset)),
    u8,
  );
function sample(stmts: AstNode[], bits: number, vol = false) {
  const name = "read" + bits;
  return new FunctionNode(r, name, {
    name,
    parameters: [{
      name: "p",
      type: vol ? new TypeInfo("volatile uint8_t *", 64, true) : ptr,
    }],
    returnType: TypeInfo.integer(bits, false),
  }, new BlockNode(r, stmts));
}
function render(fn: FunctionNode) {
  new MemoryInitializationPass(64, "little").apply(fn);
  return new CCodeGenerator().generateFunction(fn);
}
for (const bits of [16, 32, 64]) {
  for (const order of ["be", "le"]) {
    const tree = (offset: number, bad = false) => {
      const t = TypeInfo.integer(bits, false);
      let value: ExprNode | undefined;
      for (let i = 0; i < bits / 8; i++) {
        const shift = order === "le" ? i * 8 : bits - 8 - i * 8;
        const lane = new BinaryExpr(
          r,
          Op.Shl,
          mem(offset + (bad && i === 1 ? 0 : i)),
          num(shift),
          t,
        );
        value = value ? new BinaryExpr(r, Op.Or, value, lane, t) : lane;
      }
      return new ReturnNode(r, value!);
    };
    const fn = sample([tree(1)], bits);
    const code = render(fn);
    const helper = "static inline uint" + bits + "_t reflow_load" + bits +
      order;
    const cpp = new CPlusPlusCodeGenerator(), stream = new CSourceContext();
    if (
      !code.includes(helper) ||
      !cpp.renderFunction(fn, false, false, stream).code.includes(helper) ||
      cpp.renderFunction(fn, false, false, stream).code.includes(helper) ||
      cpp.generateFunction(sample([new ReturnNode(r, num(0))], bits)).includes(
        helper,
      )
    ) throw Error("load helper scope");
    if (!code.includes("return reflow_load" + bits + order + "(")) {
      throw Error(code);
    }
    const rust = sample([tree(0)], bits);
    recoverBpfUnalignedLoads(rust);
    const source = new RustCodeGenerator().generateFunction(rust);
    if (!source.includes("u" + bits + "::from_" + order)) throw Error(source);
    if (
      render(sample([tree(0, true)], bits)).includes("reflow_load") ||
      render(sample([tree(1)], bits, true)).includes("reflow_load")
    ) throw Error("duplicate or volatile byte");
  }
}
for (const mode of ["copy", "overlap", "gap", "alias", "volatile", "fill"]) {
  const writes = Array.from(
    { length: 4 },
    (_, i) =>
      new AssignmentNode(
        r,
        mem(5 + i),
        mode === "fill" ? num(42) : mem(
          i + (mode === "overlap" ? 3 : mode === "gap" && i === 3 ? 1 : 0),
          mode === "alias" ? "other" : "p",
        ),
      ),
  );
  const code = render(sample(writes, 32, mode === "volatile"));
  if (mode === "gap") {
    if (!code.includes(", 3);") || !code.includes("[4]")) throw Error(code);
    continue;
  }
  if (
    code.includes("memcpy(") !== (mode === "copy") ||
    code.includes("memset(") !== (mode === "fill")
  ) throw Error(mode + " " + code);
}
