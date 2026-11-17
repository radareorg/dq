import { generateLocatedFunction } from "../src/codegen/LineAddresses.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";
import {
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";

const call = new ExprStmtNode(
  [0x1010, 0x1014],
  new CallExpr([0x1010, 0x1014], "work", []),
);
const ret = new ReturnNode(
  [0x1020, 0x1024],
  new ConstExpr([0x1020, 0x1024], 0),
);
const fn = new FunctionNode(
  [0x1000, 0x1030],
  "sample",
  { name: "sample", returnType: TypeInfo.integer(32), parameters: [] } as any,
  new BlockNode([0x1000, 0x1030], [
    new IfNode(
      [0x1008, 0x1024],
      new ConstExpr([0x1008, 0x100c], 1),
      new BlockNode([0x1010, 0x1014], [call]),
    ),
    ret,
  ]),
);
for (
  const renderer of [
    new RustCodeGenerator(),
    new SwiftCodeGenerator(),
    new PythonCodeGenerator(),
  ]
) {
  const before = renderer.generateFunction(fn);
  const method = renderer.generateStatement;
  const result = generateLocatedFunction(renderer, fn);
  const lines = result.code.trimEnd().split("\n");
  if (
    result.code !== before || renderer.generateStatement !== method ||
    Object.hasOwn(renderer, "generateStatement")
  ) throw Error("located rendering changed source or renderer state");
  const address = (fragment: string) =>
    result.addrs[lines.findIndex((line) => line.includes(fragment))];
  if (
    address("work()") !== 0x1010 || address("return") !== 0x1020 ||
    address("if ") !== 0x1008
  ) throw Error("nested statements lost distinct instruction addresses");
  if (result.addrs.length !== lines.length || result.addrs[0] !== 0x1000) {
    throw Error("line origin table is misaligned");
  }
}
fn.attributes = functionAttributes("I");
const annotated = generateLocatedFunction(new RustCodeGenerator(), fn);
const declaration = annotated.code.split("\n").findIndex((line) =>
  line.startsWith("fn ")
);
if (annotated.addrs[declaration] !== 0x1000 || annotated.addrs[0] !== 0x1000) {
  throw Error(
    "declaration attributes displaced the function's source location",
  );
}
fn.addrRange = [0, 0x30];
call.addrRange = [0, 4];
ret.addrRange = [0x80, 0x84];
const zero = generateLocatedFunction(new RustCodeGenerator(), fn);
if (
  zero.addrs[
      zero.code.split("\n").findIndex((line) => line.includes("work()"))
    ] !== 0 || zero.addrs[
      zero.code.split("\n").findIndex((line) => line.includes("return"))
    ] !== undefined
) throw Error("zero or out-of-function addresses were mishandled");
const broken = new RustCodeGenerator();
broken.generateFunction = () => {
  throw Error("render failure");
};
const original = broken.generateStatement;
try {
  generateLocatedFunction(broken, fn);
} catch { /* expected */ }
if (
  broken.generateStatement !== original ||
  Object.hasOwn(broken, "generateStatement")
) throw Error("render failure leaked location instrumentation");
console.log(
  "PASS Rust, Swift and Python line origins, zero addresses and renderer restoration",
);
