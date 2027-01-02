import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  GotoNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  recoverBooleanReturns,
  recoverPairedSelects,
} from "../src/structurer/BooleanReturn.ts";
const r: [number, number] = [4, 8];
const v = (name = "x") => new VarRefExpr(r, name);
const c = (n: number) => new ConstExpr(r, n);
const condition = (s: string) =>
  new BinaryExpr(r, BinaryOperator.Ne, new CallExpr(r, s, []), c(0));
const block = (...nodes: AstNode[]) => new BlockNode(r, nodes);
const type = TypeInfo.integer(32);
function test(mode: string, expected?: string) {
  const set = (n: number) => new AssignmentNode(r, v(), c(n));
  const a = set(1), b = set(0);
  if (mode === "different") a.target = v("y");
  if (mode === "indirect") a.indirectStore = true;
  if (mode === "other") a.value = c(3);
  const nested = new IfNode(r, condition("second"), block(a), block(b));
  if (mode === "effect") nested.thenBlock.statements.push(set(0));
  if (mode === "missing") nested.elseBlock = undefined;
  const alt = set(mode.includes("or") ? 1 : 0);
  const branch = mode.startsWith("reverse")
    ? new IfNode(r, condition("first"), block(alt), block(nested))
    : new IfNode(r, condition("first"), block(nested), block(alt));
  const ret = new ReturnNode(r, v());
  if (mode === "unknown") ret.markUnknownValue();
  const local = new VariableDeclNode(
    r,
    "x",
    mode === "volatile" ? new TypeInfo("volatile int", 32) : type,
  );
  const body = block(local, branch, ret);
  if (mode === "escape") {
    body.statements.unshift(
      new AssignmentNode(
        r,
        v("p"),
        new UnaryExpr(r, UnaryOperator.AddressOf, v()),
      ),
    );
  }
  const fn = new FunctionNode(r, "test", {
    name: "test",
    parameters: [],
    returnType: type,
  }, body);
  const before = body.toString();
  recoverBooleanReturns(fn);
  if (
    expected
      ? ret.expr?.toString() !== expected || body.statements.includes(branch)
      : body.toString() !== before
  ) throw Error(mode + " " + body.toString());
}
test("and", "((first() != 0) && (second() != 0))");
test("or", "((first() == 0) || (second() != 0))");
test("reverse and", "((first() == 0) && (second() != 0))");
test("reverse or", "((first() != 0) || (second() != 0))");
for (
  const mode of [
    "different",
    "indirect",
    "other",
    "effect",
    "missing",
    "unknown",
    "volatile",
    "escape",
  ]
) test(mode);
console.log("PASS short-circuit return trees and blocked transformations");

for (
  const mode of [
    "zero",
    "one",
    "narrow",
    "other",
    "unknown",
    "call",
    "return",
    "clobber",
    "partial",
  ]
) {
  const bit = mode === "one" ? 1 : 0;
  const set = (n: number) => new AssignmentNode(r, v(), c(n));
  const left = v(mode === "other" ? "y" : "x");
  if (mode === "narrow") left.typeInfo = TypeInfo.integer(8);
  const equal = new BinaryExpr(
    r,
    BinaryOperator.Eq,
    left,
    c(mode === "unknown" ? 2 : bit),
  );
  const skip = new IfNode(
    r,
    new BinaryExpr(r, BinaryOperator.Eq, v("y"), c(0)),
    block(set(bit), new ReturnNode(r, v(mode === "return" ? "y" : "x"))),
  );
  const choose = new IfNode(
    r,
    mode === "call"
      ? condition("predicate")
      : new BinaryExpr(r, BinaryOperator.Ne, v("z"), c(0)),
    block(set(mode === "partial" ? bit : 1 - bit)),
  );
  const work = block(skip, choose, new ReturnNode(r, v()));
  if (mode === "clobber") work.statements.splice(1, 0, set(2));
  const branch = new IfNode(r, equal, work);
  const body = block(
    new VariableDeclNode(r, "x", type),
    branch,
    set(bit),
    new ReturnNode(r, v()),
  );
  const fn = new FunctionNode(r, "test", {
    name: "test",
    parameters: [],
    returnType: type,
  }, body);
  const before = body.toString();
  recoverBooleanReturns(fn);
  if (mode === "zero" || mode === "one") {
    const ret = body.statements.at(-1);
    if (
      body.statements.length !== 2 || !(ret instanceof ReturnNode) ||
      ret.expr?.toString() !==
        (bit
          ? "(!(((x == 1) && (y != 0)) && (z != 0)))"
          : "(((x == 0) && (y != 0)) && (z != 0))")
    ) throw Error(mode + body.toString());
  } else if (body.toString() !== before) throw Error(mode);
}

for (const mode of ["clear", "read", "unknown", "escape", "volatile"]) {
  const output = new VariableDeclNode(
    r,
    "x",
    new TypeInfo(mode === "volatile" ? "int * volatile" : "int *", 64, true),
  );
  const test = new BinaryExpr(
    r,
    BinaryOperator.Ne,
    v(mode === "read" ? "x" : "src"),
    c(3),
  );
  const ret = new ReturnNode(r, v());
  if (mode === "unknown") ret.markUnknownValue();
  const body = block(
    output,
    new AssignmentNode(r, v(), c(0)),
    new AssignmentNode(r, v(), new ConditionalExpr(r, test, c(1), c(0))),
    ret,
  );
  if (mode === "escape") {
    body.statements.unshift(
      new AssignmentNode(
        r,
        v("p"),
        new UnaryExpr(r, UnaryOperator.AddressOf, v()),
      ),
    );
  }
  const fn = new FunctionNode(r, "bit", {
    name: "bit",
    parameters: [],
    returnType: type,
  }, body);
  const before = body.toString();
  recoverBooleanReturns(fn);
  if (
    mode === "clear"
      ? body.statements.length !== 2 || ret.expr !== test
      : body.toString() !== before
  ) throw Error(mode);
}

for (
  const mode of [
    "or",
    "and",
    "nomask",
    "narrow",
    "effect",
    "escape",
    "unknown",
    "float",
    "overwrite",
    "mask0",
    "volatile",
    "different",
  ]
) {
  const d = () => v("d");
  const pred = (id: number) => {
    const cmp = new BinaryExpr(
      r,
      BinaryOperator.Eq,
      id === 2 && mode === "effect" ? new CallExpr(r, "read", []) : d(),
      c(id),
    );
    if (mode === "float") cmp.floating = true;
    return new ConditionalExpr(r, cmp, c(1), c(0));
  };
  const value = new BinaryExpr(
    r,
    mode === "and" ? BinaryOperator.And : BinaryOperator.Or,
    v(),
    mode === "different" ? v("y") : d(),
  );
  const mask = mode === "nomask" ? value : new BinaryExpr(
    r,
    BinaryOperator.And,
    value,
    c(mode === "mask0" ? 0 : 255),
  );
  const neg = new UnaryExpr(r, UnaryOperator.Neg, v());
  neg.integer = {
    bits: mode === "narrow" ? 16 : 32,
    signed: false,
    overflow: "wrap",
  };
  const ret = new ReturnNode(r, v());
  if (mode === "unknown") ret.markUnknownValue();
  const body = block(
    new VariableDeclNode(
      r,
      "d",
      mode === "volatile" ? new TypeInfo("volatile int", 32) : type,
    ),
    new VariableDeclNode(r, "x", type),
    new AssignmentNode(r, v(), pred(1)),
    new AssignmentNode(r, d(), pred(2)),
    new AssignmentNode(r, mode === "overwrite" ? d() : v(), mask),
    new AssignmentNode(r, v(), neg),
    ret,
  );
  if (mode === "escape") {
    body.statements.unshift(
      new AssignmentNode(
        r,
        v("p"),
        new UnaryExpr(r, UnaryOperator.AddressOf, d()),
      ),
    );
  }
  const fn = new FunctionNode(r, "status", {
    name: "status",
    parameters: [],
    returnType: type,
  }, body);
  const before = body.toString();
  recoverBooleanReturns(fn);
  const guard = body.statements.at(-2);
  if (["or", "and", "nomask"].includes(mode)) {
    if (
      !(guard instanceof IfNode && guard.condition instanceof BinaryExpr &&
        guard.condition.op === (mode === "and" ? "&&" : "||") &&
        guard.thenBlock.statements[0].toString().includes("-1") &&
        body.statements.at(-1)?.toString().includes("0"))
    ) throw Error(mode + " " + body.toString());
  } else if (body.toString() !== before) throw Error(mode);
}

for (
  const mode of [
    "bits",
    "jump",
    "unrelated",
    "values",
    "same",
    "other",
    "volatile",
    "alias",
    "clobber",
    "indirect",
  ]
) {
  const local = new VariableDeclNode(
    r,
    "x",
    mode === "volatile" ? new TypeInfo("volatile int", 32) : type,
  );
  const pred = new VariableDeclNode(r, "p", TypeInfo.boolean());
  const write = (first: boolean) => {
    const name = mode === "alias" ? "p" : "x";
    const test = new BinaryExpr(
      r,
      first || mode === "same" ? BinaryOperator.Ne : BinaryOperator.Eq,
      v(!first && mode === "other" ? "q" : "p"),
      c(0),
    );
    const set = new AssignmentNode(
      r,
      v(name),
      new ConditionalExpr(
        r,
        test,
        c(mode === "values" ? first ? 7 : 9 : first ? 1 : 0),
        v(name),
      ),
    );
    set.indirectStore = mode === "indirect";
    return set;
  };
  const first = write(true), last = write(false);
  const body = block(
    local,
    pred,
    first,
    ...(mode === "clobber" ? [new AssignmentNode(r, v("p"), c(1))] : []),
    last,
  );
  const fn = new FunctionNode(r, "pair", {
    name: "pair",
    parameters: [],
    returnType: type,
  }, body);
  if (mode === "jump" || mode === "unrelated") {
    last.addrRange = [8, 12];
    body.statements.unshift(new GotoNode(r, mode === "jump" ? 8 : 32));
  }
  const before = body.toString();
  recoverPairedSelects(fn);
  if (mode === "bits" || mode === "values" || mode === "unrelated") {
    if (
      body.statements.includes(last) ||
      !(mode !== "values"
        ? first.value instanceof BinaryExpr
        : first.value instanceof ConditionalExpr &&
          first.value.toString().includes("? 7 : 9"))
    ) {
      throw Error(body.toString());
    }
  } else if (before !== body.toString()) throw Error(mode);
}
