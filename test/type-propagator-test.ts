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
  getenvCall.typeInfo?.name === "char *" && getenvCall.typeInfo?.isPointer,
);
assert(
  "type propagator propagates call return type through assignment",
  resultRef.typeInfo?.name === "char *" && resultRef.typeInfo?.isPointer,
);
assert(
  "type propagator records function return type from typed return expression",
  fn.typeInfo?.name === "char *",
);

// A declared (afvj-fact) type is authoritative: assignments of int32-typed
// values must not overwrite it.
import { ConstExpr, VariableDeclNode } from "../src/ast/HighLevelAST.ts";
import { typeInfoFromCType } from "../src/types/CTypeParser.ts";

const u64 = typeInfoFromCType("uint64_t")!;
const nDecl = new VariableDeclNode([0x200, 0x204], "n", u64 as any, undefined);
const nRef = new VarRefExpr([0x204, 0x208], "n");
const nRet = new VarRefExpr([0x208, 0x20c], "n");
const fn2 = new FunctionNode(
  [0x200, 0x210],
  "keeper",
  {
    kind: TypeKind.Function,
    name: "keeper",
    returnType: int32,
    parameters: [],
  },
  new BlockNode([0x200, 0x210], [
    nDecl,
    new AssignmentNode([0x204, 0x208], nRef, new ConstExpr([0x204, 0x208], 5)),
    new ReturnNode([0x20c, 0x210], nRet),
  ]),
);

new TypePropagator({}).propagate(fn2);

assert(
  "afvj-declared type is not overwritten by the int32 default",
  nRet.typeInfo?.name === "uint64_t" && nRet.typeInfo?.size === 64,
);
