import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  TupleAssignmentNode,
  TupleExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { createRenderer, gotoStrategy } from "../src/codegen/Renderers.ts";
import { UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import type { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Config } from "../src/utils/Config.ts";

const r: [number, number] = [1, 2];
const client = {} as Radare2Client;
const ts = createRenderer("ts", client);
const int = TypeInfo.integer(32);
const bool = TypeInfo.boolean();
const dynamic = new TypeInfo("dynamic", 0);
const string = TypeInfo.pointer(new TypeInfo("char", 8));
const ref = (name: string) => new VarRefExpr(r, name);
function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

check(
  new Config().getOptions("lang")?.includes("ts") === true,
  "missing ts option",
);
check(gotoStrategy("ts", "auto") === "scoped", "ts needs scoped jumps");
check(
  ts.generateExpression(
    new UnaryExpr(r, UnaryOperator.AddressOf, ref("x")),
    0,
  ) === "addressOf(x)",
  "native address expression",
);
const flag = new VariableDeclNode(r, "flag", bool, new ConstExpr(r, 1));
flag.immutable = true;
const tmp = new VariableDeclNode(r, "tmp", int, new ConstExpr(r, "text"));
tmp.weakType = true;
const fn = new FunctionNode(
  r,
  "example",
  {
    name: "example",
    parameters: [
      { name: "r0", type: int },
      { name: "class", type: TypeInfo.pointer(string) },
      { name: "values", type: TypeInfo.array(TypeInfo.float(64)) },
      { name: "data", type: dynamic },
      { name: "opaque", type: new TypeInfo("struct foo", 0) },
    ],
    returnType: int,
  },
  new BlockNode(r, [
    flag,
    tmp,
    new AssignmentNode(r, ref("r0"), new CastExpr(r, int, ref("data"))),
    new ReturnNode(r, ref("r0")),
  ]),
);
const code = ts.generateFunction(fn);
check(
  code === createRenderer("typescript", client).generateFunction(fn),
  "alias mismatch",
);
check(
  code ===
    `function example(r0: number, class_: string[], values: number[], data: any, opaque: unknown): number {
  const flag: boolean = true;
  let tmp = "text";
  r0 = (data as number);
  return r0;
}
`,
  code,
);
const js = createRenderer("js", client).generateFunction(fn);
check(
  js.includes("function example(r0, class_, values, data, opaque) {") &&
    js.includes("let flag = 1;") && js.includes("r0 = data;"),
  js,
);

const asyncFn = new FunctionNode(
  r,
  "fetchValue",
  {
    name: "fetchValue",
    parameters: [],
    returnType: int,
  },
  new BlockNode(r, [
    new ReturnNode(r, new CallExpr(r, "__await", [new ConstExpr(r, 7)])),
  ]),
);
const promise = ts.generateFunction(asyncFn);
check(
  promise.includes("async function fetchValue(): Promise<number>"),
  promise,
);
asyncFn.name = "stream";
asyncFn.body.statements.unshift(
  new ExprStmtNode(r, new CallExpr(r, "__yield", [new ConstExpr(r, 2)])),
);
const stream = ts.generateFunction(asyncFn);
check(
  stream.includes(
    "async function* stream(): AsyncGenerator<unknown, number, unknown>",
  ),
  stream,
);

const missing = new ReturnNode(r);
missing.markUnknownValue();
const partial = new FunctionNode(r, "partial", {
  name: "partial",
  parameters: [],
  returnType: int,
}, new BlockNode(r, [missing]));
const result = ts.generateFunction(partial);
check(
  result.includes("partial(): unknown") &&
    result.includes("return __reflow_unknown_value("),
  result,
);

const pair = new FunctionNode(
  r,
  "pair",
  {
    name: "pair",
    parameters: [],
    returnType: int,
    returnTypes: [int, string],
  },
  new BlockNode(r, [
    new ReturnNode(
      r,
      new TupleExpr(r, [new ConstExpr(r, 3), new ConstExpr(r, "ok")]),
    ),
  ]),
);
const tuple = ts.generateFunction(pair);
check(
  tuple.includes("pair(): [number, string]") &&
    tuple.includes('return [3, "ok"];'),
  tuple,
);

const unpack = ts.generateFunction(
  new FunctionNode(
    r,
    "unpack",
    {
      name: "unpack",
      parameters: [],
      returnType: string,
    },
    new BlockNode(r, [
      new TupleAssignmentNode(
        r,
        [ref("r1"), ref("r2")],
        new CallExpr(r, "pair", []),
      ),
      new ReturnNode(r, ref("r2")),
    ]),
  ),
);
check(
  unpack.includes("let r1, r2;") && unpack.includes("[r1, r2] = pair();"),
  unpack,
);

// Pipe to deno check using a .ts file to verify the generated functions together.
if (Deno.args.includes("--emit")) {
  console.log(
    [
      "declare function __reflow_unknown_value(reason: string, address: number): unknown;",
      code,
      promise,
      stream,
      result,
      tuple,
      unpack,
    ].join("\n"),
  );
}
