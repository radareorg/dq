import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  recoverNestedGuards,
  recoverSharedReturnGuards,
} from "../src/structurer/NestedGuard.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  int = TypeInfo.integer(32);
for (
  const mode of [
    "plain",
    "fallback",
    "different",
    "unpaired",
    "alias",
    "indirect",
    "other",
    "nonlocal",
  ]
) {
  const set = new AssignmentNode(
    r,
    v("tmp"),
    new CallExpr(r, "read_value", []),
  );
  set.indirectStore = mode === "indirect";
  const test = new BinaryExpr(
    r,
    BinaryOperator.Le,
    v(mode === "other" ? "flag" : "tmp"),
    new ConstExpr(r, 17),
  );
  test.integer = integerSemantics(32);
  const fallback = (n: number) =>
    new BlockNode(r, [new AssignmentNode(r, v("flag"), new ConstExpr(r, n))]);
  const inner = new IfNode(r, test, fallback(1));
  const guard = new IfNode(
    r,
    new CallExpr(r, "ready", []),
    new BlockNode(r, [set, inner]),
  );
  if (mode !== "plain") {
    guard.elseBlock = fallback(0);
    if (mode !== "unpaired") {
      inner.elseBlock = fallback(mode === "different" ? 1 : 0);
    }
  }
  const fn = new FunctionNode(
    r,
    "sample",
    { name: "sample", parameters: [], returnType: int },
    new BlockNode(r, [
      ...(mode === "nonlocal"
        ? []
        : [new VariableDeclNode(r, "tmp", TypeInfo.integer(64))]),
      new VariableDeclNode(r, "flag", int),
      ...(mode === "alias"
        ? [
          new ExprStmtNode(
            r,
            new CallExpr(r, "keep", [
              new UnaryExpr(r, UnaryOperator.AddressOf, v("tmp")),
            ]),
          ),
        ]
        : []),
      guard,
      new ReturnNode(r, v("tmp")),
    ]),
  );
  const before = fn.toString();
  recoverNestedGuards(fn);
  if (mode === "plain" || mode === "fallback") {
    const c = new CCodeGenerator();
    c.casts = false;
    const code = c.generateFunction(fn);
    if (
      !code.includes("ready() && ((uint32_t)(tmp = read_value()) <= 17)") ||
      code.split("read_value()").length !== 2 ||
      code.split("flag = 0").length !== (mode === "plain" ? 1 : 2) ||
      !code.includes("return tmp;")
    ) throw Error(code);
  } else if (before !== fn.toString()) throw Error(mode);
}

for (
  const mode of [
    "direct",
    "single",
    "pair",
    "address",
    "volatile",
    "different",
    "exit",
    "duplicate",
    "effect",
    "indirect",
    "store",
    "unknown",
    "self",
  ]
) {
  const block = (n: number) =>
    new BlockNode(r, [
      new ReturnNode(
        mode === "exit" && n ? [4, 8] : r,
        new ConstExpr(r, mode === "different" && n ? 2 : 1),
      ),
    ]);
  const first = new IfNode(r, v("stop"), block(0));
  const test = new BinaryExpr(
    r,
    BinaryOperator.Gt,
    v("sum"),
    new ConstExpr(r, 17),
  );
  test.integer = integerSemantics(32);
  const second = new IfNode(r, test, block(1));
  if (mode === "unknown") {
    (second.thenBlock.statements[0] as ReturnNode).markUnknownValue();
  }
  const x = mode === "self" ? "sum" : "x";
  const set = new AssignmentNode(r, v(x), new CallExpr(r, "read_value", []));
  set.indirectStore = mode === "indirect";
  const other = mode === "effect"
    ? new CallExpr(r, "read_other", [])
    : v(mode === "duplicate" ? x : "base");
  const add = new AssignmentNode(
    r,
    v("sum"),
    new BinaryExpr(r, BinaryOperator.Add, other, v(x)),
  );
  add.indirectStore = mode === "store";
  const work = mode === "direct" ? [] : mode === "single" ? [add] : [set, add];
  const fn = new FunctionNode(
    r,
    "sample",
    { name: "sample", parameters: [], returnType: int },
    new BlockNode(r, [
      new VariableDeclNode(
        r,
        "x",
        mode === "volatile" ? new TypeInfo("volatile int", 32) : int,
      ),
      new VariableDeclNode(r, "base", int),
      new VariableDeclNode(r, "sum", int),
      ...(mode === "address"
        ? [
          new ExprStmtNode(
            r,
            new UnaryExpr(r, UnaryOperator.AddressOf, v("x")),
          ),
        ]
        : []),
      first,
      ...work,
      second,
      new ReturnNode(r, v("sum")),
    ]),
  );
  const before = fn.toString();
  recoverSharedReturnGuards(fn);
  if (["direct", "single", "pair"].includes(mode)) {
    const c = new CCodeGenerator();
    c.casts = false;
    const code = c.generateFunction(fn);
    if (
      !code.includes("stop ||") || !code.includes("return sum;") ||
      mode === "pair" &&
        (!code.includes("(sum = (base + (x = read_value())))") ||
          code.split("read_value()").length !== 2)
    ) throw Error(code);
  } else if (before !== fn.toString()) throw Error(mode);
}
console.log("PASS short-circuit guards keep dependent writes and shared exits");

for (
  const mode of [
    "same",
    "different",
    "width",
    "escaping",
    "unresolved",
    "separate",
  ]
) {
  const cleanup = (other = false) => {
    const ret = new ReturnNode(r, new ConstExpr(r, 0));
    if (other && mode === "unresolved") ret.markUnknownValue();
    return new BlockNode(r, [
      new ExprStmtNode(
        other && mode === "separate" ? [10, 12] : r,
        new CallExpr(r, other && mode === "different" ? "cancel" : "finish", [
          v("handle"),
        ]),
      ),
      ret,
    ]);
  };
  const branch = new IfNode(
    r,
    v("skip"),
    cleanup(),
    new BlockNode(r, [
      new AssignmentNode(r, v("tmp"), new CallExpr(r, "location", [])),
      new AssignmentNode(r, v("tmp"), new MemExpr(r, v("tmp"), int)),
      new IfNode(
        r,
        new BinaryExpr(r, BinaryOperator.Eq, v("tmp"), new ConstExpr(r, 7)),
        cleanup(true),
        new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, 2))]),
      ),
    ]),
  );
  const fn = new FunctionNode(
    r,
    "sample",
    { name: "sample", parameters: [], returnType: int },
    new BlockNode(r, [
      new VariableDeclNode(r, "tmp", TypeInfo.integer(64)),
      ...(mode === "escaping"
        ? [
          new ExprStmtNode(
            r,
            new UnaryExpr(r, UnaryOperator.AddressOf, v("tmp")),
          ),
        ]
        : []),
      branch,
    ]),
  );
  const before = fn.toString();
  recoverSharedReturnGuards(fn, mode === "width" ? 32 : 64);
  const code = new CCodeGenerator().generateFunction(fn);
  if (
    mode === "same"
      ? !/skip.*\|\|.*location\(\)/.test(code) ||
        code.split("finish(").length !== 2 ||
        code.split("location(").length !== 2
      : before !== fn.toString()
  ) throw Error(mode + code);
}

for (
  const mode of [
    "share",
    "call",
    "args",
    "alias",
    "volatile",
    "escape",
    "synthetic",
    "other",
    "result",
    "effect",
  ]
) {
  const literal = (n: number) => new ConstExpr(r, n);
  const x = v("status"), y = v("out");
  const check = (first: boolean) => {
    const call = new CallExpr(r, "report", [
      literal(!first && mode === "args" ? 5 : 3),
    ]);
    call.targetAddr = (!first && mode === "call") ? 32 : 16;
    const ret = new ReturnNode(
      r,
      v(!first && mode === "result" ? "another" : "saved"),
    );
    if (mode === "synthetic" && !first) ret.markUnknownValue();
    const test = new BinaryExpr(
      r,
      first ? BinaryOperator.Lt : BinaryOperator.Eq,
      first ? (mode === "effect" ? new CallExpr(r, "test", []) : x) : y,
      literal(0),
    );
    return new IfNode(
      r,
      test,
      new BlockNode(r, [
        new AssignmentNode(
          r,
          v(mode === "alias" ? "status" : "saved"),
          first ? v(mode === "other" ? "unknown" : "status") : literal(7),
        ),
        new ExprStmtNode(r, call),
        ret,
      ]),
    );
  };
  const slot = new VariableDeclNode(r, "out", int, v("value"));
  const body = new BlockNode(r, [
    new VariableDeclNode(
      r,
      "status",
      mode === "volatile" ? new TypeInfo("volatile int", 32) : int,
    ),
    new VariableDeclNode(r, "saved", int),
    check(true),
    slot,
    check(false),
    new ReturnNode(r, v("out")),
  ]);
  if (mode === "escape") {
    body.statements.unshift(
      new ExprStmtNode(r, new UnaryExpr(r, UnaryOperator.AddressOf, x)),
    );
  }
  const fn = new FunctionNode(r, "cleanup", {
    name: "cleanup",
    parameters: [],
    returnType: int,
  }, body);
  const before = fn.toString();
  recoverSharedReturnGuards(fn);
  const code = new CCodeGenerator().generateFunction(fn);
  if (
    mode === "share"
      ? slot.initializer || code.split("report(").length !== 2 ||
        !/status.*< 0.*\|\|.*out = value/.test(code) ||
        !code.includes("status >= 0")
      : before !== fn.toString()
  ) throw Error(mode + code);
}

for (const mode of ["chain", "outer else", "inner else", "sibling"]) {
  const block = () => new BlockNode(r, [new ReturnNode(r, v("value"))]);
  const inner = new IfNode(r, new CallExpr(r, "second", []), block());
  const outer = new IfNode(
    r,
    new CallExpr(r, "first", []),
    new BlockNode(r, [inner]),
  );
  if (mode === "inner else") inner.elseBlock = block();
  if (mode === "outer else") outer.elseBlock = block();
  if (mode === "sibling") {
    outer.thenBlock.statements.push(new ReturnNode(r, v("other")));
  }
  const fn = new FunctionNode(r, "nested", {
    name: "nested",
    parameters: [],
    returnType: int,
  }, new BlockNode(r, [outer]));
  const before = fn.toString();
  recoverNestedGuards(fn);
  if (mode === "chain") {
    if (
      !fn.toString().includes("first() && second()") ||
      outer.thenBlock !== inner.thenBlock
    ) throw Error(fn.toString());
  } else if (before !== fn.toString()) throw Error(mode);
}
