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

// A comparison result is boolean, and a function returning one is typed Bool.
import { BinaryExpr, UnaryExpr } from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";

const cmp = new BinaryExpr(
  [0x300, 0x304],
  BinaryOperator.Eq,
  new VarRefExpr([0, 0], "a"),
  new VarRefExpr([0, 0], "b"),
);
const fn3 = new FunctionNode(
  [0x300, 0x310],
  "is_equal",
  {
    kind: TypeKind.Function,
    name: "is_equal",
    returnType: int32,
    parameters: [],
  },
  new BlockNode([0x300, 0x310], [new ReturnNode([0x304, 0x308], cmp)]),
);
new TypePropagator({}).propagate(fn3);
assert("comparison expression is boolean", cmp.typeInfo?.name === "bool");
assert(
  "function returning a comparison is typed bool",
  (fn3.signature as any).returnType?.name === "bool",
);

// Bitwise `&` stays integer; logical `!` is boolean.
const bitAnd = new BinaryExpr(
  [0, 0],
  BinaryOperator.And,
  new VarRefExpr([0, 0], "x"),
  new VarRefExpr([0, 0], "y"),
);
const notExpr = new UnaryExpr([0, 0], UnaryOperator.LogicalNot, cmp);
new TypePropagator({}).propagate(
  new FunctionNode(
    [0, 4],
    "t",
    { kind: TypeKind.Function, name: "t", returnType: int32, parameters: [] },
    new BlockNode([0, 4], [
      new AssignmentNode([0, 4], new VarRefExpr([0, 0], "z"), bitAnd),
      new AssignmentNode([0, 4], new VarRefExpr([0, 0], "n"), notExpr),
    ]),
  ),
);
assert("bitwise and is not boolean", bitAnd.typeInfo?.name !== "bool");
assert("logical not is boolean", notExpr.typeInfo?.name === "bool");

// A weak (register-width) declaration initialized with a comparison is
// refined to bool; an authoritative afvj type is never refined.
{
  const weakDecl = new VariableDeclNode(
    [0, 0],
    "flag",
    TypeInfo.integer(64) as any,
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Lt,
      new VarRefExpr([0, 0], "a"),
      new VarRefExpr([0, 0], "b"),
    ),
  );
  (weakDecl as any).weakType = true;
  const strongDecl = new VariableDeclNode(
    [0, 0],
    "kept",
    TypeInfo.integer(64) as any,
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Lt,
      new VarRefExpr([0, 0], "c"),
      new VarRefExpr([0, 0], "d"),
    ),
  );
  new TypePropagator({}).propagate(
    new FunctionNode(
      [0, 4],
      "flags",
      {
        kind: TypeKind.Function,
        name: "flags",
        returnType: int32,
        parameters: [],
      },
      new BlockNode([0, 4], [weakDecl, strongDecl]),
    ),
  );
  assert(
    "weak int decl initialized with a comparison becomes bool",
    weakDecl.typeDesc?.name === "bool",
  );
  assert(
    "authoritative int decl is not refined to bool",
    strongDecl.typeDesc?.name === "int64_t",
  );
}

// A weak decl initialized with a decoded small-string constant becomes String
// — but only for the Swift backend (a C string constant stays a char* / width).
import { GlobalConfig } from "../src/utils/Config.ts";
{
  const makeDecl = () => {
    const lit = new ConstExpr(
      [0, 0],
      7237970109966541168,
      TypeInfo.integer(64),
    );
    (lit as any).asciiComment = "password123";
    const decl = new VariableDeclNode(
      [0, 0],
      "x21",
      TypeInfo.integer(64) as any,
      lit,
    );
    (decl as any).weakType = true;
    new TypePropagator({}).propagate(
      new FunctionNode(
        [0, 4],
        "s",
        {
          kind: TypeKind.Function,
          name: "s",
          returnType: int32,
          parameters: [],
        },
        new BlockNode([0, 4], [decl]),
      ),
    );
    return decl;
  };

  GlobalConfig.set("lang", "swift");
  assert(
    "swift: weak decl with a string literal becomes String",
    makeDecl().typeDesc?.name === "String",
  );
  GlobalConfig.set("lang", "C");
  assert(
    "c: string literal does not become the Swift String type",
    makeDecl().typeDesc?.name !== "String",
  );
}
