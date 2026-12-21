import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { recoverArmVfpValues } from "../src/semantics/ArmVfp.ts";
import { containsObservableEffect, countAst } from "../src/ast/AstTraversal.ts";

const r: [number, number] = [0x1000, 0x1100];
const sizes = new Map([["s0", 32], ["s1", 32], ["fpscr", 32]]);
const arch = ArchModel.fromRegisterProfile({
  reg_info: [...sizes].map(([name, size], i) => ({
    name,
    size,
    offset: i * 32,
  })),
});
const parser = new EsilParser(sizes, "pc", true);
const mapper = new ExprMapper({
  arch,
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
for (const op of ["F2D", "D2F"]) {
  const conversion = mapper.mapExpr(parser.parse("32,s0," + op)!);
  if (
    !(conversion instanceof CallExpr) || containsObservableEffect(conversion)
  ) throw Error("pure conversion " + op);
  conversion.args[0] = new CallExpr(r, "readSample", []);
  if (!containsObservableEffect(conversion)) {
    throw Error("lost argument evaluation " + op);
  }
}
// Compare s0 with s1, preserving FPSCR controls and producing ARM's four
// ordered/unordered NZCV outcomes. This is scalar VFP, independent of firmware.
const cmp =
  "32,s0,F2D,32,s0,F2D,F==,32,s1,F2D,32,s1,F2D,F==,&,?{,32,s1,F2D,32,s0,F2D,F==,?{,0x60000000,}{,32,s1,F2D,32,s0,F2D,F<,?{,0x80000000,}{,0x20000000,},},}{,0x30000000,},0x0fffffff,fpscr,&,|,fpscr,:=";
const vmrs =
  "31,fpscr,>>,1,&,nf,:=,30,fpscr,>>,1,&,zf,:=,29,fpscr,>>,1,&,cf,:=,28,fpscr,>>,1,&,vf,:=";
function effects(esil: string): AstNode[] {
  return parser.parseAll(esil).map((effect) => {
    if (
      !(effect instanceof AssignExpression) ||
      !(effect.dst instanceof RegisterExpression)
    ) throw Error("expected register assignment");
    return new AssignmentNode(
      r,
      new VarRefExpr(r, effect.dst.register.name),
      mapper.mapExpr(effect.src),
    );
  });
}
const ref = (name: string) => new VarRefExpr(r, name);
const not = (value: ExprNode) =>
  new UnaryExpr(r, UnaryOperator.LogicalNot, value);
const and = (a: ExprNode, b: ExprNode) =>
  new BinaryExpr(r, BinaryOperator.And, a, b);
const or = (a: ExprNode, b: ExprNode) =>
  new BinaryExpr(r, BinaryOperator.Or, a, b);
const xor = () => new BinaryExpr(r, BinaryOperator.Xor, ref("nf"), ref("vf"));
const conditions = {
  eq: () => ref("zf"),
  ne: () => not(ref("zf")),
  hs: () => ref("cf"),
  lo: () => not(ref("cf")),
  mi: () => ref("nf"),
  pl: () => not(ref("nf")),
  vs: () => ref("vf"),
  vc: () => not(ref("vf")),
  hi: () => and(ref("cf"), not(ref("zf"))),
  ls: () => or(not(ref("cf")), ref("zf")),
  ge: () => not(xor()),
  lt: xor,
  gt: () => and(not(ref("zf")), not(xor())),
  le: () => or(ref("zf"), xor()),
};
function bits(value: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value, true);
  return view.getUint32(0, true);
}
function sample(a: number, b: number, condition: () => ExprNode): FunctionNode {
  return new FunctionNode(
    r,
    "compare",
    {
      name: "compare",
      returnType: new TypeInfo("int32_t", 0),
      parameters: [],
    },
    new BlockNode(r, [
      new VariableDeclNode(
        r,
        "s0",
        TypeInfo.integer(32),
        new ConstExpr(r, bits(a)),
      ),
      new VariableDeclNode(
        r,
        "s1",
        TypeInfo.integer(32),
        new ConstExpr(r, bits(b)),
      ),
      ...effects(cmp),
      ...effects(vmrs),
      new IfNode(
        r,
        condition(),
        new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, 1))]),
        new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, 0))]),
      ),
    ]),
  );
}
function evaluate(fn: FunctionNode): number {
  const variables = new Map<string, number>([["fpscr", 0x12345]]);
  const value = (node: AstNode | undefined): number => {
    if (node instanceof ConstExpr) return Number(node.value);
    if (node instanceof VarRefExpr) return variables.get(node.name)!;
    if (node instanceof CastExpr) {
      const integer = node.toType.name.match(/^(u?)int(8|16|32|64)_t$/);
      if (integer) {
        const bits = Number(integer[2]);
        const operand = BigInt(value(node.expr));
        return Number(
          integer[1]
            ? BigInt.asUintN(bits, operand)
            : BigInt.asIntN(bits, operand),
        );
      }
    }
    if (node instanceof ConditionalExpr) {
      return value(value(node.condition) ? node.whenTrue : node.whenFalse);
    }
    if (node instanceof UnaryExpr && node.op === "!") {
      return +!value(node.operand);
    }
    if (node instanceof CallExpr && node.func === "__reflow_esil_f2d") {
      const view = new DataView(new ArrayBuffer(4));
      view.setUint32(0, value(node.args[0]), true);
      return view.getFloat32(0, true);
    }
    if (node instanceof BinaryExpr) {
      const a = value(node.left), b = value(node.right);
      switch (node.op) {
        case "==":
          return +(a === b);
        case "!=":
          return +(a !== b);
        case "<":
          return +(a < b);
        case "<=":
          return +(a <= b);
        case ">":
          return +(a > b);
        case ">=":
          return +(a >= b);
        case "&":
          return a & b;
        case "|":
          return a | b;
        case "^":
          return a ^ b;
        case ">>":
          return a >>> b;
      }
    }
    throw Error(`unhandled expression ${node}`);
  };
  const execute = (statements: AstNode[]): number | undefined => {
    for (const node of statements) {
      if (node instanceof VariableDeclNode) {
        variables.set(node.name, value(node.initializer));
      } else if (
        node instanceof AssignmentNode && node.target instanceof VarRefExpr
      ) variables.set(node.target.name, value(node.value));
      else if (node instanceof ReturnNode) return value(node.expr);
      else if (node instanceof IfNode) {
        const result = execute(
          value(node.condition)
            ? node.thenBlock.statements
            : node.elseBlock?.statements || [],
        );
        if (result !== undefined) return result;
      } else throw Error(`unhandled statement ${node}`);
    }
  };
  return execute(fn.body.statements)!;
}
for (const [condition, make] of Object.entries(conditions)) {
  for (
    const [a, b] of [[1, 2], [2, 1], [-0, 0], [Infinity, Infinity], [NaN, 0], [
      0,
      NaN,
    ]]
  ) {
    const fn = sample(a, b, make), expected = evaluate(fn);
    recoverArmVfpValues(fn);
    const actual = evaluate(fn);
    if (
      actual !== expected ||
      countAst(
        fn.body,
        (node) => node instanceof VarRefExpr && node.name === "fpscr",
      )
    ) throw Error(`${condition}: ${a},${b}: ${actual} != ${expected}`);
  }
  console.log(
    `PASS ${condition}: floating condition preserves six ordered/unordered cases`,
  );
}
{
  const fn = sample(1, 2, conditions.gt);
  fn.body.statements.unshift(
    new AssignmentNode(r, ref("control_snapshot"), ref("fpscr")),
  );
  recoverArmVfpValues(fn);
  if (
    !countAst(
      fn.body,
      (node) => node instanceof VarRefExpr && node.name === "fpscr",
    )
  ) throw Error("an observed FPSCR control snapshot was discarded");
  console.log(
    "PASS explicit FPSCR reads keep the original status-register representation",
  );
}

{
  const fn = sample(1, 2, conditions.gt);
  const fpscr = fn.body.statements[2];
  if (
    !(fpscr instanceof AssignmentNode && fpscr.value instanceof BinaryExpr &&
      fpscr.value.right instanceof ConditionalExpr &&
      fpscr.value.right.whenTrue instanceof ConditionalExpr &&
      fpscr.value.right.whenTrue.condition instanceof BinaryExpr)
  ) throw Error("missing comparison");
  const read = fpscr.value.right.whenTrue.condition.left;
  if (!(read instanceof CallExpr)) throw Error("missing f2d");
  read.args[0].addrRange = [0x9000, 0x9004];
  recoverArmVfpValues(fn);
  if (
    !countAst(
      fn.body,
      (node) => node instanceof VarRefExpr && node.name === "fpscr",
    )
  ) throw Error("merged unrelated floating reads");
  console.log("PASS mismatched floating operand provenance");
}

for (const mask of [0xffffffff, 0x7fffffff]) {
  const f = sample(1, 2, () => ref("zf"));
  const operand = () => new VarRefExpr(r, "a", new TypeInfo("float", 32));
  const choice = new ConditionalExpr(r, ref("zf"), operand(), operand());
  const expression = new BinaryExpr(
    r,
    BinaryOperator.And,
    choice,
    new ConstExpr(r, mask),
  );
  const stmt = new AssignmentNode(r, ref("result"), expression);
  f.body.statements = [stmt];
  recoverArmVfpValues(f, true);
  if (stmt.value !== (mask === 0xffffffff ? choice : expression)) {
    throw Error("only a full float register mask is redundant");
  }
}
