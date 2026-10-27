import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { countAst, someAst } from "../src/ast/AstTraversal.ts";
import { CallInlining, type InlineBody } from "../src/analysis/CallInlining.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { JavaScriptCodeGenerator } from "../src/codegen/JavaScriptCodeGenerator.ts";
import { generateLocatedFunction } from "../src/codegen/LineAddresses.ts";
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Config } from "../src/utils/Config.ts";

function assert(message: string, condition: boolean): void {
  if (!condition) throw Error(message);
  console.log(`PASS ${message}`);
}
const range: [number, number] = [0x1000, 0x1004];
const childRange: [number, number] = [0x2000, 0x2010];
const int = TypeInfo.integer(32);
const ref = (name: string) => new VarRefExpr(range, name, int);
const num = (n: number) => new ConstExpr(range, n, int);
const add = (a: AstNode, b: AstNode) =>
  new BinaryExpr(range, BinaryOperator.Add, a as any, b as any, int);
function fn(address: number, statements: AstNode[], parameters: string[] = []) {
  const r: [number, number] = [address, address + 0x10];
  return new FunctionNode(r, address === 0x1000 ? "caller" : "child", {
    kind: TypeKind.Function,
    name: "function",
    returnType: int as any,
    parameters: parameters.map((name) => ({ name, type: int as any })),
  }, new BlockNode(r, statements));
}
function call(address: number | undefined, args: any[] = []) {
  const call = new CallExpr(range, "child", args, int);
  call.targetAddr = address;
  return call;
}
function inline(
  root: FunctionNode,
  bodies: Map<number, InlineBody>,
  lang = "c",
) {
  new CallInlining(
    (address) => bodies.get(address),
    (name) => /^r\d+$/.test(name),
    lang,
  )
    .apply(root);
  return root;
}
const config = new Config();
assert(
  "call inlining defaults off and exposes boolean choices",
  config.getBoolean("inline") === false &&
    config.getOptions("inline")?.join(",") === "true,false" &&
    config.setFromString("inline=true")?.value === true,
);

// Execute the rendered result: each argument has effects and the callee writes
// its own parameter/local, which intentionally share names with the caller.
const child = fn(0x2000, [
  new VariableDeclNode(childRange, "local", int as any, ref("x")),
  new AssignmentNode(childRange, ref("x"), add(ref("x"), num(1))),
  new ReturnNode(childRange, add(ref("local"), ref("x"))),
], ["x"]);
const original = JSON.stringify(child);
const root = fn(0x1000, [
  new VariableDeclNode(range, "local", int as any, num(100)),
  new VariableDeclNode(range, "inline_0_result", int as any, num(3)),
  new VariableDeclNode(
    range,
    "a",
    int as any,
    call(0x2000, [new CallExpr(range, "next", [], int)]),
  ),
  new VariableDeclNode(
    range,
    "b",
    int as any,
    call(0x2000, [new CallExpr(range, "next", [], int)]),
  ),
  new ReturnNode(range, add(add(ref("a"), ref("b")), ref("local"))),
]);
inline(
  root,
  new Map([[0x2000, { ast: child, locals: ["local"] }]]),
  "javascript",
);
let evaluations = 0;
const code = new JavaScriptCodeGenerator().generateFunction(root);
const result = new Function("next", `${code}\nreturn caller();`)(() =>
  ++evaluations
);
assert(
  "repeated calls evaluate arguments once and isolate writable parameters and locals",
  result === 108 && evaluations === 2,
);
assert(
  "cached callee trees are not changed by expansion",
  JSON.stringify(child) === original,
);
assert(
  "generated names do not collide with caller names",
  new Set(
    root.body.statements.filter((s) => s instanceof VariableDeclNode)
      .map((s) => (s as VariableDeclNode).name),
  ).size ===
    root.body.statements.filter((s) => s instanceof VariableDeclNode).length,
);

const early = fn(0x2000, [
  new IfNode(
    childRange,
    ref("x"),
    new BlockNode(childRange, [
      new ReturnNode(childRange, num(7)),
    ]),
  ),
  new ReturnNode(childRange, num(9)),
], ["x"]);
const earlyCaller = inline(
  fn(0x1000, [new ReturnNode(range, add(call(0x2000, [num(1)]), num(2)))]),
  new Map([[0x2000, { ast: early, locals: [] }]]),
);
const earlyCode = new CCodeGenerator().generateFunction(earlyCaller);
assert(
  "early returns use a private exit and retain the caller continuation",
  countAst(earlyCaller, (n) => n instanceof ReturnNode) === 1 &&
    countAst(earlyCaller, (n) => n instanceof GotoNode) === 2 &&
    countAst(earlyCaller, (n) => n instanceof LabelNode) === 1 &&
    earlyCode.includes("goto inline_0_end;") && earlyCode.includes("+ 2"),
);
for (const generator of [new CCodeGenerator(), new JavaScriptCodeGenerator()]) {
  const located = generator instanceof CCodeGenerator
    ? generator.generateFunctionWithLineAddrs(earlyCaller)
    : generateLocatedFunction(generator, earlyCaller);
  assert(
    "expanded instruction origins survive located output",
    located.addrs.includes(0x2000),
  );
}
const jsEarly = inline(
  fn(0x1000, [new ReturnNode(range, call(0x2000, [num(1)]))]),
  new Map([[0x2000, { ast: early, locals: [] }]]),
  "javascript",
);
assert(
  "renderers without goto retain early-return calls",
  someAst(jsEarly, (n) => n instanceof CallExpr),
);

const nested = fn(0x2000, [
  new ReturnNode(childRange, add(call(0x3000), num(3))),
]);
const leaf = fn(0x3000, [new ReturnNode([0x3000, 0x3004], num(7))]);
const nestedRoot = inline(
  fn(0x1000, [new ReturnNode(range, add(call(0x2000), num(2)))]),
  new Map([[0x2000, { ast: nested, locals: [] }], [0x3000, {
    ast: leaf,
    locals: [],
  }]]),
  "javascript",
);
assert(
  "nested marked bodies expand and execute the continuation",
  !someAst(nestedRoot, (n) => n instanceof CallExpr) &&
    new Function(
        `${
          new JavaScriptCodeGenerator().generateFunction(nestedRoot)
        }; return caller();`,
      )() === 12,
);

const recursive = fn(0x2000, [
  new ReturnNode(childRange, add(call(0x2000), num(1))),
]);
const recursiveRoot = inline(
  fn(0x1000, [new ReturnNode(range, call(0x2000))]),
  new Map([[0x2000, { ast: recursive, locals: [] }]]),
);
assert(
  "self-recursion remains a call inside one expansion",
  countAst(recursiveRoot, (n) => n instanceof CallExpr) === 1 &&
    recursiveRoot.inlineOrigins?.length === 1,
);
const mutualA = fn(0x2000, [new ReturnNode(childRange, call(0x3000))]);
const mutualB = fn(0x3000, [new ReturnNode([0x3000, 0x3004], call(0x2000))]);
const mutualRoot = inline(
  fn(0x1000, [new ReturnNode(range, call(0x2000))]),
  new Map([
    [0x2000, { ast: mutualA, locals: [] }],
    [0x3000, { ast: mutualB, locals: [] }],
  ]),
);
assert(
  "mutual recursion stops at the active function",
  mutualRoot.inlineOrigins?.length === 2 &&
    countAst(mutualRoot, (n) => n instanceof CallExpr) === 1,
);
const repeatedEarly = inline(
  fn(0x1000, [
    new ExprStmtNode(range, call(0x2000, [num(0)])),
    new ReturnNode(range, call(0x2000, [num(1)])),
  ]),
  new Map([[0x2000, { ast: early, locals: [] }]]),
);
assert(
  "repeated early-return expansions have distinct exit labels",
  countAst(repeatedEarly, (n) => n instanceof LabelNode) === 2 &&
    new CCodeGenerator().generateFunction(repeatedEarly).includes(
      "inline_1_end:",
    ),
);
const globalChild = fn(0x2000, [
  new ReturnNode(childRange, ref("inline_0_result")),
]);
const globalRoot = inline(
  fn(0x1000, [new ReturnNode(range, call(0x2000))]),
  new Map([[0x2000, { ast: globalChild, locals: [] }]]),
  "javascript",
);
assert(
  "callee globals are not shadowed by generated result variables",
  new Function(
    "inline_0_result",
    `${
      new JavaScriptCodeGenerator().generateFunction(globalRoot)
    }; return caller();`,
  )(42) === 42,
);
const zeroRoot = inline(
  fn(0x1000, [new ReturnNode(range, call(0))]),
  new Map([[0, { ast: fn(0, [new ReturnNode([0, 4], num(7))]), locals: [] }]]),
);
assert(
  "address zero is an eligible callee",
  !someAst(zeroRoot, (n) => n instanceof CallExpr),
);

for (
  const [name, expression] of [
    [
      "short-circuit",
      new BinaryExpr(range, BinaryOperator.LogAnd, ref("ready"), call(0x2000)),
    ],
    [
      "conditional",
      new ConditionalExpr(range, ref("ready"), call(0x2000), num(0)),
    ],
    ["effectful sibling", add(new CallExpr(range, "other", []), call(0x2000))],
    ["memory/global ordering", add(ref("global"), call(0x2000))],
  ] as const
) {
  const preserved = inline(
    fn(0x1000, [new ReturnNode(range, expression)]),
    new Map([[0x2000, { ast: leaf, locals: [] }]]),
  );
  assert(`${name} calls are not hoisted`, !preserved.inlineOrigins?.length);
}
const loop = new LoopNode(
  range,
  LoopType.While,
  undefined,
  call(0x2000),
  undefined,
  new BlockNode(range),
);
inline(fn(0x1000, [loop]), new Map([[0x2000, { ast: leaf, locals: [] }]]));
assert(
  "loop conditions keep their original evaluation frequency",
  loop.condition instanceof CallExpr,
);

for (
  const [name, body, args] of [
    ["missing body", undefined, []],
    ["mismatched parameters", { ast: child, locals: [] }, []],
    ["unbound argument storage", {
      ast: child,
      locals: [],
      unboundArguments: ["local"],
    }, [num(1)]],
    ["implicit entry-register input", {
      ast: fn(0x2000, [
        new VariableDeclNode(childRange, "r0", int as any),
        new AssignmentNode(childRange, ref("r0"), add(ref("r0"), num(1))),
        new ReturnNode(childRange, ref("r0")),
      ]),
      locals: [],
    }, []],
    ["fallthrough return path", {
      ast: fn(0x2000, [
        new IfNode(
          childRange,
          num(1),
          new BlockNode(childRange, [new ReturnNode(childRange, num(7))]),
        ),
      ]),
      locals: [],
    }, []],
  ] as const
) {
  const preserved = inline(
    fn(0x1000, [new ReturnNode(range, call(0x2000, [...args]))]),
    body ? new Map([[0x2000, body]]) : new Map(),
  );
  assert(
    `${name} remains a call`,
    someAst(preserved, (n) => n instanceof CallExpr),
  );
}

const chain = new Map<number, InlineBody>();
for (let i = 1; i <= 20; i++) {
  chain.set(i, {
    ast: fn(i, [new ReturnNode(range, i === 20 ? num(7) : call(i + 1))]),
    locals: [],
  });
}
const bounded = inline(fn(0x1000, [new ReturnNode(range, call(1))]), chain);
assert(
  "expansion depth is bounded",
  bounded.inlineOrigins?.length === 15 &&
    countAst(bounded, (n) => n instanceof CallExpr) === 1,
);
const many = inline(
  fn(
    0x1000,
    Array.from({ length: 140 }, () => new ExprStmtNode(range, call(0x3000))),
  ),
  new Map([[0x3000, { ast: leaf, locals: [] }]]),
);
assert(
  "expanded call-site count is bounded",
  many.inlineOrigins?.length === 128 &&
    countAst(many, (n) => n instanceof CallExpr) === 12,
);
