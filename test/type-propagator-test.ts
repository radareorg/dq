import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { FunctionType, TypeKind } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const int32 = TypeInfo.integer(32) as any;
const sig: FunctionType = {
  kind: TypeKind.Function,
  name: "main",
  returnType: int32,
  parameters: [],
};

const getenvCall = new CallExpr([0x100, 0x104], "getenv", []);
const resultRef = new VarRefExpr([0x104, 0x108], "result");
const fn = new FunctionNode(
  [0x100, 0x10c],
  "main",
  sig,
  new BlockNode([0x100, 0x10c], [
    new AssignmentNode([0x104, 0x108], resultRef, getenvCall),
    new ReturnNode([0x108, 0x10c], resultRef),
  ]),
);

new TypePropagator({
  getFunctionType: (name) =>
    name === "getenv" ? { name: "getenv", ret: "char *", args: [] } : null,
}).propagate(fn);

assert(
  "type propagator annotates call return type from resolver",
  getenvCall.typeInfo?.name === "int8_t*" && getenvCall.typeInfo?.isPointer,
);
assert(
  "type propagator propagates call return type through assignment",
  resultRef.typeInfo?.name === "int8_t*" && resultRef.typeInfo?.isPointer,
);
assert(
  "type propagator records function return type from typed return expression",
  fn.typeInfo?.name === "int8_t*",
);
