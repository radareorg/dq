import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CastExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
const r: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(r, s);
const n = (value: number) => new ConstExpr(r, value);
const i32 = TypeInfo.integer(32);
const u32 = TypeInfo.integer(32, false);
for (const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  for (
    const mode of [
      "signed",
      "unsigned",
      "masked",
      "narrow",
      "wrong",
      "other",
      "indirect",
      "volatile",
      "different",
      "else",
      "pretest",
      "step",
    ]
  ) {
    const type = mode === "volatile"
      ? new TypeInfo("volatile int32_t", 32)
      : mode === "unsigned"
      ? u32
      : i32;
    const mask = (x: BinaryExpr | VarRefExpr) =>
      new CastExpr(
        r,
        u32,
        new BinaryExpr(r, Op.And, n(mode === "narrow" ? 255 : 4294967295), x),
      );
    const masked = mode === "masked" || mode === "narrow";
    const copy = new AssignmentNode(
      r,
      v("old"),
      masked ? mask(v("i")) : v("i"),
    );
    const step = new BinaryExpr(
      r,
      masked ? Op.Add : Op.Sub,
      masked ? mask(v("i")) : v(mode === "other" ? "y" : "old"),
      n(mode === "step" ? 2 : 1),
    );
    const update = new AssignmentNode(r, v("i"), masked ? mask(step) : step);
    update.indirectStore = mode === "indirect";
    const exit = new IfNode(
      r,
      new BinaryExpr(r, Op.Eq, v(mode === "wrong" ? "i" : "old"), n(0)),
      new BlockNode(r, [new BreakNode(r)]),
    );
    if (mode === "else") exit.elseBlock = new BlockNode(r, []);
    const loop = new LoopNode(
      r,
      LoopType.While,
      undefined,
      mode === "pretest" ? v("gate") : n(1),
      undefined,
      new BlockNode(r, [copy, update, exit, new BreakNode(r)]),
    );
    const fn = new FunctionNode(
      r,
      "sample",
      { name: "sample", parameters: [{ name: "i", type }], returnType: i32 },
      new BlockNode(r, [
        new VariableDeclNode(
          r,
          "old",
          mode === "different" ? TypeInfo.integer(64) : i32,
        ),
        loop,
        new ReturnNode(r, v("i")),
      ]),
    );
    const before = fn.toString();
    const code = generator.generateFunction(fn);
    if (before !== fn.toString()) throw Error("renderer modified loop");
    if (mode === "signed" || mode === "masked" || mode === "unsigned") {
      if (
        !code.includes("old != 0") || code.includes("while (1)") ||
        !code.includes(
          mode === "unsigned"
            ? "old = i--"
            : mode === "masked"
            ? "i = (uint32_t)i + 1"
            : "i = (uint32_t)i - 1",
        )
      ) throw Error(code);
    } else if (!code.includes("if (")) throw Error(mode + " " + code);
  }
}
console.log(
  "PASS loop guards test the saved value and update the counter even on exit",
);
