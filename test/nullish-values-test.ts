import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  cloneAst,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  NullishExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { sameAstValue } from "../src/ast/ValueEquality.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import { ValueKind, valueKinds } from "../src/analysis/ValueKinds.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  NullishExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { sameIRValue } from "../src/ir/ValueEquality.ts";
import {
  liftHermesValues,
  mapHermesInstruction,
} from "../src/semantics/Hermes.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { createRenderer } from "../src/codegen/Renderers.ts";
import type { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";
import { testClient } from "./harness/client.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
import { constants, nullishLiterals } from "../src/api/Query.ts";

Logger.setLevel("ERROR");
function check(ok: boolean, reason: string) {
  if (!ok) throw Error(reason);
}
const r: [number, number] = [1, 2];
const undef = new NullishExpr(r, "undefined");
const nil = new NullishExpr(r, "null");
const zero = new ConstExpr(r, 0);
const tagged = new ConstExpr(r, 0);
tagged.literalKind = "null";
const variable = (name: string) => new VarRefExpr(r, name);
const dynamic = new TypeInfo("dynamic", 0);
const renderer = (language: string) =>
  createRenderer(language, { isDartSnapshot: () => false } as Radare2Client);
check(
  sameAstValue(nil, cloneAst(nil)) && !sameAstValue(nil, undef) &&
    !sameAstValue(nil, zero),
  "AST identities",
);
check(
  sameIRValue(new NullishExpression("null"), new NullishExpression("null")) &&
    !sameIRValue(
      new NullishExpression("undefined"),
      new NullishExpression("null"),
    ) &&
    !sameIRValue(
      new NullishExpression("null"),
      new ConstantExpression(new IRConstant(0, 32)),
    ),
  "IR identities",
);

function instruction(op: string, ...regs: string[]) {
  const inst = new IRInstruction(
    1,
    2,
    IROpcode.Invalid,
    [],
    undefined,
    undefined,
    op,
  );
  inst.opex = { operands: regs.map((value) => ({ type: "reg", value })) };
  return inst;
}
const ir = new IRFunction("example", 1);
ir.javascriptVm = "hermes";
const instructions = [
  instruction("load_const_null", "r0"),
  instruction("mov", "r1", "r0"),
  instruction("load_const_undefined", "r0"),
  instruction("mov", "r2", "r0"),
  instruction("load_const_zero", "r0"),
  instruction("mov", "r3", "r0"),
];
for (const inst of instructions) {
  liftHermesValues(inst);
  ir.addInstruction(inst, 1);
}
new ConstPropPass().apply(ir);
for (const [i, expected] of [[1, nil], [3, undef], [4, zero]] as const) {
  const mapped = mapHermesInstruction(instructions[i], {});
  check(
    mapped instanceof AssignmentNode && sameAstValue(mapped.value, expected),
    "Hermes " + i,
  );
}
const literals = [nil, undef, zero, tagged];
for (const lang of ["js", "ts"]) {
  const out = renderer(lang);
  check(
    out.generateExpression(variable("undefined"), 0) === "undefined_" &&
      out.generateExpression(undef, 0) === "undefined" &&
      out.generateExpression(new ConstExpr(r, "undefined"), 0) ===
        '"undefined"',
    "shadowed undefined",
  );
}
check(
  constants(literals, 0).length === 1 &&
    nullishLiterals(literals, "null").length === 2 &&
    nullishLiterals(literals, "undefined").length === 1,
  "query isolates zero",
);
for (const op of ["eq", "strict_eq"]) {
  const cmp = instruction(op, "r4", "r1", "r2");
  liftHermesValues(cmp);
  ir.addInstruction(cmp, 1);
  new ConstPropPass().apply(ir);
  const statement = mapHermesInstruction(cmp, {});
  if (
    !(statement instanceof AssignmentNode) ||
    !(statement.value instanceof BinaryExpr)
  ) throw Error("missing comparison");
  const code = renderer("js").generateExpression(statement.value, 0);
  check(new Function("return " + code)() === (op === "eq"), code);
}
const copy = instructions[5].expr;
check(
  copy instanceof AssignExpression && copy.src instanceof ConstantExpression &&
    copy.src.constant.value === 0,
  "zero kills old register value",
);
const missing = mapHermesInstruction(instruction("ret"), {});
check(
  missing instanceof ReturnNode && missing.expr instanceof CallExpr &&
    missing.expr.callKind === "unknown-value",
  "missing operand is not undefined",
);

for (
  const [lang, token] of Object.entries({
    c: "NULL",
    cpp: "nullptr",
    objc: "nil",
    python: "None",
    swift: "nil",
    go: "nil",
    rust: "None",
    java: "null",
    kotlin: "null",
    vala: "null",
    csharp: "null",
    dart: "null",
    js: "null",
    ts: "null",
  })
) {
  const out = renderer(lang);
  const render = (v: ConstExpr | NullishExpr) => out.generateExpression(v, 0);
  check(
    render(nil) === token && render(tagged) === token &&
      render(undef) ===
        (["js", "ts"].includes(lang) ? "undefined" : "__reflow_undefined") &&
      render(zero) === "0",
    lang + " literal rendering",
  );
}

const flag = () => variable("flag");
const x = () => variable("x");
const copied = variable("copy");
const choose = new FunctionNode(
  r,
  "choose",
  {
    name: "choose",
    returnType: dynamic,
    parameters: [{ name: "flag", type: dynamic }],
  },
  new BlockNode(r, [
    new VariableDeclNode(r, "x", dynamic, zero),
    new IfNode(
      r,
      new BinaryExpr(r, BinaryOperator.StrictEq, flag(), new ConstExpr(r, 1)),
      new BlockNode(r, [new AssignmentNode(r, x(), nil)]),
      new BlockNode(r, [
        new IfNode(
          r,
          flag(),
          new BlockNode(r, [new AssignmentNode(r, x(), undef)]),
        ),
      ]),
    ),
    new VariableDeclNode(r, "copy", dynamic, x()),
    new ReturnNode(r, copied),
  ]),
);
const prop = new TypePropagator({ javascript: true });
prop.propagate(choose);
const all = ValueKind.Zero | ValueKind.Null | ValueKind.Undefined;
check(valueKinds(copied) === all, "join through copies");
const ts = renderer("ts").generateFunction(choose);
check(
  ts.includes("): number | null | undefined {") &&
    ts.includes("let x: number | null | undefined"),
  ts,
);
const js = renderer("js").generateFunction(choose);
const evaluate = new Function(js + ";return choose;")();
check(
  evaluate(0) === 0 && evaluate(1) === null && evaluate(2) === undefined,
  js,
);
for (const lang of ["json", "sexp"]) {
  const text = renderer(lang).generateFunction(choose);
  check(
    text.includes("nullish") && text.includes("undefined") &&
      text.includes("zero"),
    text,
  );
}

for (
  const [op, accepted] of [[BinaryOperator.StrictEq, ValueKind.Null], [
    BinaryOperator.Eq,
    ValueKind.Null | ValueKind.Undefined,
  ]] as const
) {
  const fn = cloneAst(choose);
  const yes = x(), no = x();
  fn.body.statements.splice(
    2,
    2,
    new IfNode(
      r,
      new BinaryExpr(r, op, x(), nil),
      new BlockNode(r, [new ReturnNode(r, yes)]),
    ),
    new ReturnNode(r, no),
  );
  prop.propagate(fn);
  check(
    valueKinds(yes) === accepted && valueKinds(no) === (all & ~accepted),
    "branch narrowing " + op,
  );
}
check(
  valueKinds(
    new BinaryExpr(
      r,
      BinaryOperator.Coalesce,
      new ConditionalExpr(r, flag(), zero, nil),
      undef,
    ),
  ) === (ValueKind.Zero | ValueKind.Undefined),
  "?? preserves zero",
);
const loopRead = x();
const loopFn = new FunctionNode(
  r,
  "loop",
  { name: "loop", parameters: [], returnType: dynamic },
  new BlockNode(r, [
    new VariableDeclNode(r, "x", dynamic, zero),
    new LoopNode(
      r,
      LoopType.While,
      undefined,
      flag(),
      undefined,
      new BlockNode(r, [new AssignmentNode(r, x(), nil)]),
    ),
    new ReturnNode(r, loopRead),
  ]),
);
prop.propagate(loopFn);
check(valueKinds(loopRead) === (ValueKind.Null | ValueKind.Zero), "loop merge");
const ternary = new ConditionalExpr(
  r,
  new BinaryExpr(r, BinaryOperator.StrictEq, x(), nil),
  zero,
  x(),
);
const narrowed = cloneAst(choose);
narrowed.body.statements.splice(2, 2, new ReturnNode(r, ternary));
prop.propagate(narrowed);
check(
  valueKinds(ternary) === (ValueKind.Zero | ValueKind.Undefined),
  "ternary narrowing",
);
if (Deno.args.includes("--emit")) console.log(ts);

for (
  const [op, literal, type] of [["null", "null", "null"], [
    "undefined",
    "undefined",
    "undefined",
  ], ["zero", "0", "number"]]
) {
  const ops = [["load_const_" + op, "r0"], ["mov", "r1", "r0"], ["ret", "r1"]]
    .map(([name, ...regs], i) => ({
      addr: i + 1,
      size: 1,
      type: name === "ret" ? "ret" : "mov",
      opcode: name + " " + regs.join(", "),
      opex: { operands: regs.map((value) => ({ type: "reg", value })) },
      esil: i === 0 ? "0,r0,=" : i === 1 ? "r0,r1,=" : "",
    }));
  const client = testClient({
    getFunctionAt: () => ({ name: "sample", addr: 1, size: 3, callconv: "" }),
    getFunctionSignature: () => ({
      name: "sample",
      args: [],
      ret: "dynamic",
      reflowJavaScriptVm: "hermes",
      reflowExactSignature: true,
    }),
    getBinLang: () => "hermes",
    getFunctionCFG: () => ({ blocks: [{ addr: 1, size: 3, succs: [], ops }] }),
  });
  for (const lang of ["js", "ts"]) {
    const fn = new IRBuilder(client, lang).buildIRForFunctionAt(1)!;
    const { ast, renderer } = decompileFunction(fn, client, lang);
    const output = renderer.generateFunction(ast);
    check(
      output.includes("return " + literal + ";") &&
        (lang === "js" || output.includes("): " + type + " {")),
      output,
    );
  }
}
