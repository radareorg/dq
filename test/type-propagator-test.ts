import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  BinaryOperator,
  FunctionType,
  TypeKind,
  UnaryOperator,
} from "../src/ir/IRTypes.ts";
import {
  coreFoundationPrototype,
  coreFoundationTypeInfo,
  resolveCoreFoundationTypeConstraints,
} from "../src/semantics/CoreFoundation.ts";
import { inferSwiftLiteralType } from "../src/semantics/SwiftTypes.ts";
import { typeInfoFromCType } from "../src/types/CTypeParser.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const int32 = TypeInfo.integer(32) as any;

// Source-aware managed lifters can know a member type even without a native
// struct layout for its receiver.
{
  const member = new MemberAccessExpr(
    [0, 4],
    new VarRefExpr([0, 4], "widget", new TypeInfo("Example.Widget", 64, true)),
    "offset",
    TypeInfo.integer(32),
  );
  const fn = new FunctionNode(
    [0, 4],
    "managed_member",
    {
      kind: TypeKind.Function,
      name: "managed_member",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 4], [new ReturnNode([0, 4], member)]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "existing managed member types survive receiver fallback",
    member.typeInfo?.name === "int32_t",
  );
}

// A null arm does not erase the specific pointer type of a conditional.
{
  const charPointer = typeInfoFromCType("char *")!;
  const conditional = new ConditionalExpr(
    [0, 4],
    new VarRefExpr([0, 4], "condition"),
    new VarRefExpr([0, 4], "text", charPointer),
    new ConstExpr([0, 4], 0),
  );
  const fn = new FunctionNode(
    [0, 4],
    "nullable_pointer",
    {
      kind: TypeKind.Function,
      name: "nullable_pointer",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 4], [new ReturnNode([0, 4], conditional)]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "conditional null arm preserves the other pointer type",
    conditional.typeInfo?.name === "char *",
  );
}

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
  getenvCall.typeInfo?.name === "char *" &&
    getenvCall.typeInfo?.isPointer === true,
);
assert(
  "type propagator propagates call return type through assignment",
  resultRef.typeInfo?.name === "char *" &&
    resultRef.typeInfo?.isPointer === true,
);
assert(
  "type propagator records function return type from typed return expression",
  fn.typeInfo?.name === "char *",
);

// A declared (afvj-fact) type is authoritative: assignments of int32-typed
// values must not overwrite it.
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
// only when the caller injects Swift literal semantics.
{
  const makeDecl = (swift = false) => {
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
    new TypePropagator({
      inferLiteralType: swift ? inferSwiftLiteralType : undefined,
    }).propagate(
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

  assert(
    "injected Swift semantics refine a string literal to String",
    makeDecl(true).typeDesc?.name === "String",
  );
  assert(
    "the language-neutral propagator does not assume Swift literal types",
    makeDecl().typeDesc?.name !== "String",
  );
}

// A known callee prototype constrains a weak ABI-width parameter before the
// ordinary forward pass, including references that precede the call.
{
  const beforeCall = new VarRefExpr([0, 0], "arg1");
  const atCall = new VarRefExpr([0, 0], "arg1");
  const weakParameter = {
    name: "arg1",
    type: TypeInfo.integer(64) as any,
    weakType: true,
  };
  const typedFunction = new FunctionNode(
    [0, 12],
    "uses_cf_string",
    {
      kind: TypeKind.Function,
      name: "uses_cf_string",
      returnType: int32,
      parameters: [weakParameter],
    },
    new BlockNode([0, 12], [
      new ExprStmtNode(
        [0, 4],
        new BinaryExpr(
          [0, 4],
          BinaryOperator.Ne,
          beforeCall,
          new ConstExpr([0, 4], 0),
        ),
      ),
      new ExprStmtNode(
        [4, 8],
        new CallExpr([4, 8], "CFStringGetLength", [atCall]),
      ),
    ]),
  );
  new TypePropagator({
    getFunctionType: coreFoundationPrototype,
    parseType: coreFoundationTypeInfo,
  }).propagate(typedFunction);
  assert(
    "callee parameter type backpropagates to a weak function parameter",
    weakParameter.type.name === "CFStringRef" &&
      (weakParameter.type as TypeInfo).isPointer,
  );
  assert(
    "type constraints apply to parameter uses before and at the call",
    beforeCall.typeInfo?.name === "CFStringRef" &&
      atCall.typeInfo?.name === "CFStringRef",
  );

  const strongParameter = {
    name: "source",
    type: typeInfoFromCType("char *") as any,
  };
  const strongFunction = new FunctionNode(
    [0, 4],
    "keeps_explicit_parameter",
    {
      kind: TypeKind.Function,
      name: "keeps_explicit_parameter",
      returnType: int32,
      parameters: [strongParameter],
    },
    new BlockNode([0, 4], [
      new ExprStmtNode(
        [0, 4],
        new CallExpr([0, 4], "CFStringGetLength", [
          new VarRefExpr([0, 4], "source"),
        ]),
      ),
    ]),
  );
  new TypePropagator({
    getFunctionType: coreFoundationPrototype,
    parseType: coreFoundationTypeInfo,
  }).propagate(strongFunction);
  assert(
    "callee constraints preserve an explicit strong parameter type",
    strongParameter.type.name === "char *",
  );

  const strongInteger = {
    name: "handle",
    type: TypeInfo.integer(64) as any,
  };
  const strongVoidPointer = {
    name: "opaque",
    type: typeInfoFromCType("void *") as any,
  };
  const strongTypesFunction = new FunctionNode(
    [0, 8],
    "keeps_explicit_integer_and_opaque_pointer",
    {
      kind: TypeKind.Function,
      name: "keeps_explicit_integer_and_opaque_pointer",
      returnType: int32,
      parameters: [strongInteger, strongVoidPointer],
    },
    new BlockNode([0, 8], [
      new ExprStmtNode(
        [0, 4],
        new CallExpr([0, 4], "CFStringGetLength", [
          new VarRefExpr([0, 4], "handle"),
        ]),
      ),
      new ExprStmtNode(
        [4, 8],
        new CallExpr([4, 8], "CFStringGetLength", [
          new VarRefExpr([4, 8], "opaque"),
        ]),
      ),
    ]),
  );
  new TypePropagator({
    getFunctionType: coreFoundationPrototype,
    parseType: coreFoundationTypeInfo,
  }).propagate(strongTypesFunction);
  assert(
    "callee constraints preserve an explicit strong integer type",
    strongInteger.type.name === "int64_t",
  );
  assert(
    "callee constraints preserve an explicit opaque pointer type",
    strongVoidPointer.type.name === "void *",
  );

  const inferMutableString = (reverse: boolean): string => {
    const parameter = {
      name: "arg1",
      type: TypeInfo.integer(64) as any,
      weakType: true,
    };
    const calls = [
      new ExprStmtNode(
        [0, 4],
        new CallExpr([0, 4], "CFStringGetLength", [
          new VarRefExpr([0, 4], "arg1"),
        ]),
      ),
      new ExprStmtNode(
        [4, 8],
        new CallExpr([4, 8], "CFStringAppend", [
          new VarRefExpr([4, 8], "arg1"),
          new VarRefExpr([4, 8], "suffix"),
        ]),
      ),
    ];
    new TypePropagator({
      getFunctionType: coreFoundationPrototype,
      parseType: coreFoundationTypeInfo,
      resolveTypeConstraints: resolveCoreFoundationTypeConstraints,
    }).propagate(
      new FunctionNode(
        [0, 8],
        "uses_mutable_string",
        {
          kind: TypeKind.Function,
          name: "uses_mutable_string",
          returnType: int32,
          parameters: [parameter],
        },
        new BlockNode([0, 8], reverse ? calls.reverse() : calls),
      ),
    );
    return parameter.type.name;
  };
  assert(
    "compatible call constraints resolve independently of statement order",
    inferMutableString(false) === "CFMutableStringRef" &&
      inferMutableString(true) === "CFMutableStringRef",
  );

  const sameArmRegister = (left: string, right: string): boolean => {
    const canonical = (name: string) => name.replace(/^w(\d+)$/, "x$1");
    return canonical(left) === canonical(right);
  };
  const aliasedArg = {
    name: "arg1",
    type: TypeInfo.integer(64) as any,
    weakType: true,
  };
  const aliasClobberFn = new FunctionNode(
    [0, 12],
    "alias_clobber",
    {
      kind: TypeKind.Function,
      name: "alias_clobber",
      returnType: int32,
      parameters: [aliasedArg],
    },
    new BlockNode([0, 12], [
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "x0"),
        new VarRefExpr([0, 4], "arg1"),
      ),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "w0"),
        new ConstExpr([4, 8], 0),
      ),
      new ExprStmtNode(
        [8, 12],
        new CallExpr([8, 12], "CFStringGetLength", [
          new VarRefExpr([8, 12], "x0"),
        ]),
      ),
    ]),
  );
  new TypePropagator({
    getFunctionType: coreFoundationPrototype,
    parseType: coreFoundationTypeInfo,
    sameRegister: sameArmRegister,
  }).propagate(aliasClobberFn);
  assert(
    "width-alias clobber blocks backward API constraints",
    aliasedArg.type.name === "int64_t",
  );

  const reachableArg = {
    name: "reachable_arg",
    type: TypeInfo.integer(64) as any,
    weakType: true,
  };
  const unreachableArg = {
    name: "unreachable_arg",
    type: TypeInfo.integer(64) as any,
    weakType: true,
  };
  const gotoRegister = new VariableDeclNode(
    [0, 0],
    "x0",
    TypeInfo.integer(64) as any,
  );
  (gotoRegister as any).weakType = true;
  const gotoConstraintFn = new FunctionNode(
    [0, 24],
    "goto_constraint_barrier",
    {
      kind: TypeKind.Function,
      name: "goto_constraint_barrier",
      returnType: int32,
      parameters: [reachableArg, unreachableArg],
    },
    new BlockNode([0, 24], [
      gotoRegister,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "x0"),
        new VarRefExpr([0, 4], "reachable_arg"),
      ),
      new GotoNode([4, 8], 16, "constraint_join"),
      new AssignmentNode(
        [8, 12],
        new VarRefExpr([8, 12], "x0"),
        new VarRefExpr([8, 12], "unreachable_arg"),
      ),
      new LabelNode([16, 16], "constraint_join"),
      new ExprStmtNode(
        [16, 20],
        new CallExpr([16, 20], "CFStringGetLength", [
          new VarRefExpr([16, 20], "x0"),
        ]),
      ),
    ]),
  );
  new TypePropagator({
    getFunctionType: coreFoundationPrototype,
    parseType: coreFoundationTypeInfo,
    sameRegister: sameArmRegister,
  }).propagate(gotoConstraintFn);
  assert(
    "goto and label barriers reject unreachable API constraints",
    unreachableArg.type.name === "int64_t",
  );

  const resultDecl = new VariableDeclNode(
    [8, 12],
    "result",
    TypeInfo.integer(64) as any,
    new VarRefExpr([8, 12], "x0"),
  );
  (resultDecl as any).weakType = true;
  const returnAliasFn = new FunctionNode(
    [0, 12],
    "return_alias_clobber",
    {
      kind: TypeKind.Function,
      name: "return_alias_clobber",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], [
      new ExprStmtNode([0, 4], new CallExpr([0, 4], "getenv", [])),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "w0"),
        new ConstExpr([4, 8], 0),
      ),
      resultDecl,
    ]),
  );
  new TypePropagator({
    getFunctionType: (name) =>
      name === "getenv" ? { ret: "char *", args: [] } : undefined,
    sameRegister: sameArmRegister,
    registerAliases: (name) =>
      new Set(sameArmRegister(name, "x0") ? ["w0", "x0"] : [name]),
  }).propagate(returnAliasFn);
  assert(
    "width-alias clobber blocks stale call-result typing",
    resultDecl.typeDesc.name === "int64_t",
  );
}

// A dereference width constrains the source-level copy chain, without typing
// a reused raw register globally.
{
  const arg2 = {
    name: "arg2",
    type: TypeInfo.integer(64) as any,
    weakType: true,
  };
  const saved = new VariableDeclNode(
    [0, 0],
    "saved_flag",
    TypeInfo.integer(64) as any,
  );
  (saved as any).weakType = true;
  const temporary = new VariableDeclNode(
    [0, 0],
    "x9",
    TypeInfo.integer(64) as any,
  );
  (temporary as any).weakType = true;
  const fn = new FunctionNode(
    [0, 16],
    "writes_flag",
    {
      kind: TypeKind.Function,
      name: "writes_flag",
      returnType: int32,
      parameters: [arg2],
    },
    new BlockNode([0, 16], [
      saved,
      temporary,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "saved_flag"),
        new VarRefExpr([0, 4], "arg2"),
      ),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "x9"),
        new VarRefExpr([4, 8], "saved_flag"),
      ),
      new AssignmentNode(
        [8, 12],
        new MemExpr(
          [8, 12],
          new VarRefExpr([8, 12], "x9"),
          TypeInfo.integer(8, false),
        ),
        new ConstExpr([8, 12], 1),
      ),
    ]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "byte dereference backpropagates through a saved parameter copy",
    arg2.type.name === "uint8_t *" && saved.typeDesc.name === "uint8_t *",
  );
  assert(
    "path-local pointer inference does not globally type a raw register",
    temporary.typeDesc.name === "int64_t",
  );
}

// Memory flow is attached only to stable storage. Reusing an address register
// must not leak an earlier pointee type into an unrelated load.
{
  const charPointer = typeInfoFromCType("char *")!;
  const firstAddress = new VarRefExpr([0, 4], "x0");
  const unrelatedLoad = new MemExpr(
    [8, 12],
    new VarRefExpr([8, 12], "x0"),
  );
  const fn = new FunctionNode(
    [0, 16],
    "reuses_address_register",
    {
      kind: TypeKind.Function,
      name: "reuses_address_register",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 16], [
      new AssignmentNode(
        [0, 4],
        new MemExpr([0, 4], firstAddress, charPointer),
        new VarRefExpr([0, 4], "typed", charPointer),
      ),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "x0"),
        new ConstExpr([4, 8], 0x1000),
      ),
      new ReturnNode([8, 12], unrelatedLoad),
    ]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "memory typing does not collide across a reused address register",
    unrelatedLoad.typeInfo?.name !== "char *",
  );
}

// Stable memory facts replace one another in straight-line code and join only
// where native control flow joins.
{
  const charPointer = coreFoundationTypeInfo("const char *")!;
  const bytePointer = typeInfoFromCType("uint8_t *")!;
  const address = () => new VarRefExpr([0, 0], "global.slot");
  const load = new MemExpr([8, 12], address());
  const fn = new FunctionNode(
    [0, 12],
    "loads_latest_global_store",
    {
      kind: TypeKind.Function,
      name: "loads_latest_global_store",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], [
      new AssignmentNode(
        [0, 4],
        new MemExpr([0, 4], address()),
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new AssignmentNode(
        [4, 8],
        new MemExpr([4, 8], address()),
        new VarRefExpr([4, 8], "bytes", bytePointer),
      ),
      new ReturnNode([8, 12], load),
    ]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "the latest sequential stable-memory store determines a load",
    load.typeInfo?.name === "uint8_t *",
  );

  const mergedLoad = new MemExpr([8, 12], address());
  const mergedFn = new FunctionNode(
    [0, 12],
    "loads_joined_global_store",
    {
      kind: TypeKind.Function,
      name: "loads_joined_global_store",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], [
      new IfNode(
        [0, 8],
        new VarRefExpr([0, 4], "condition"),
        new BlockNode([0, 4], [
          new AssignmentNode(
            [0, 4],
            new MemExpr([0, 4], address()),
            new VarRefExpr([0, 4], "text", charPointer),
          ),
        ]),
        new BlockNode([4, 8], [
          new AssignmentNode(
            [4, 8],
            new MemExpr([4, 8], address()),
            new VarRefExpr([4, 8], "bytes", bytePointer),
          ),
        ]),
      ),
      new ReturnNode([8, 12], mergedLoad),
    ]),
  );
  new TypePropagator({}).propagate(mergedFn);
  assert(
    "incompatible stable-memory stores join at a branch merge",
    mergedLoad.typeInfo?.name === "void *",
  );
}

// Break exits bypass the iterator, while continue paths pass through it.
{
  const voidPointer = typeInfoFromCType("void *")!;
  const charPointer = coreFoundationTypeInfo("const char *")!;
  const bytePointer = typeInfoFromCType("uint8_t *")!;
  const loopWithExit = (control: BreakNode | ContinueNode) => {
    const returned = new VarRefExpr([12, 16], "loop_value");
    const fn = new FunctionNode(
      [0, 16],
      control instanceof BreakNode ? "break_flow" : "continue_flow",
      {
        kind: TypeKind.Function,
        name: control instanceof BreakNode ? "break_flow" : "continue_flow",
        returnType: int32,
        parameters: [],
      },
      new BlockNode([0, 16], [
        new VariableDeclNode(
          [0, 0],
          "loop_value",
          voidPointer as any,
        ),
        new LoopNode(
          [0, 12],
          LoopType.While,
          undefined,
          new VarRefExpr([0, 4], "loop_condition"),
          new AssignmentNode(
            [8, 12],
            new VarRefExpr([8, 12], "loop_value"),
            new VarRefExpr([8, 12], "bytes", bytePointer),
          ),
          new BlockNode([4, 8], [
            new AssignmentNode(
              [4, 8],
              new VarRefExpr([4, 8], "loop_value"),
              new VarRefExpr([4, 8], "text", charPointer),
            ),
            control,
          ]),
        ),
        new ReturnNode([12, 16], returned),
      ]),
    );
    new TypePropagator({}).propagate(fn);
    return returned;
  };
  assert(
    "break flow bypasses the loop iterator",
    loopWithExit(new BreakNode([8, 8])).typeInfo?.name === "const char *",
  );
  assert(
    "continue flow passes through the loop iterator",
    loopWithExit(new ContinueNode([8, 8])).typeInfo?.name === "uint8_t *",
  );
}

// MemExpr.typeInfo is the loaded value type. Loading a pointer must not be
// mistaken for loading its pointee.
{
  const charPointer = typeInfoFromCType("char *")!;
  const loaded = new MemExpr(
    [0, 4],
    new VarRefExpr([0, 4], "slot", typeInfoFromCType("char **")),
    charPointer,
  );
  const fn = new FunctionNode(
    [0, 8],
    "loads_pointer",
    {
      kind: TypeKind.Function,
      name: "loads_pointer",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [new ReturnNode([4, 8], loaded)]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "pointer-valued memory loads preserve the pointer type",
    loaded.typeInfo?.name === "char *" && loaded.typeInfo?.isPointer === true,
  );
}

// Allocations and list lookups can reach the same return slot through
// either an untyped value or a known null.
{
  function returnedSlot(
    name: string,
    width: number,
    constant?: number,
    source: "default" | "r2" = "default",
  ) {
    const ref = () => new VarRefExpr([0, 4], name);
    const slot = new VariableDeclNode(
      [0, 4],
      name,
      typeInfoFromCType("uint64_t *")!,
    );
    slot.weakType = true;
    const value = constant === undefined
      ? new CallExpr([0, 4], "unknown", [])
      : new ConstExpr([0, 4], constant);
    const fn = new FunctionNode(
      [0, 12],
      "lookup",
      {
        kind: TypeKind.Function,
        name: "lookup",
        returnType: int32,
        returnRegisterWriteWidth: width,
        returnTypeSource: source,
        parameters: [],
      },
      new BlockNode([0, 12], [
        slot,
        new IfNode(
          [0, 8],
          new VarRefExpr([0, 4], "ok"),
          new BlockNode([0, 8], [
            new AssignmentNode([0, 4], ref(), value),
            new ReturnNode([4, 8], ref()),
          ]),
        ),
        new AssignmentNode([8, 12], ref(), new ConstExpr([8, 12], 0)),
        new ReturnNode([8, 12], ref()),
      ]),
    );
    new TypePropagator().propagate(fn);
    return fn.signature.returnType.name;
  }
  assert(
    "full-width nullable return slot keeps its concrete pointer",
    returnedSlot("result", 64) === "uint64_t *",
  );
  assert(
    "narrow return writes keep the integer type",
    returnedSlot("result", 32) === "int32_t",
  );
  assert(
    "reused registers do not imply a nullable pointer",
    returnedSlot("x8", 64) === "int32_t",
  );
  assert(
    "nonzero integer constants stay scalar",
    returnedSlot("result", 64, 42) === "int32_t",
  );
  assert(
    "known return signatures stay authoritative",
    returnedSlot("result", 64, undefined, "r2") === "int32_t",
  );
}

// A specific pointer return dominates void* allocation storage and null.
{
  const charPointer = typeInfoFromCType("char *")!;
  const voidPointer = typeInfoFromCType("void *")!;
  const returns = [
    new ReturnNode([0, 4], new ConstExpr([0, 4], 0)),
    new ReturnNode(
      [4, 8],
      new VarRefExpr([4, 8], "allocated", voidPointer),
    ),
    new ReturnNode(
      [8, 12],
      new VarRefExpr([8, 12], "direct", charPointer),
    ),
  ];
  const pointerFn = new FunctionNode(
    [0, 12],
    "pointer_join",
    {
      kind: TypeKind.Function,
      name: "pointer_join",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], returns),
  );
  new TypePropagator({}).propagate(pointerFn);
  assert(
    "return type join prefers a specific pointer over void pointer and null",
    pointerFn.signature.returnType.name === "char *",
  );
}

// An explicit void* storage keeps its declaration, while compatible concrete
// pointer values can still make a use/return more specific.
{
  const voidPointer = typeInfoFromCType("void *")!;
  const charPointer = coreFoundationTypeInfo("const char *")!;
  const storage = new VariableDeclNode(
    [0, 0],
    "storage",
    voidPointer as any,
  );
  const returned = new VarRefExpr([4, 8], "storage");
  const fn = new FunctionNode(
    [0, 8],
    "returns_concrete_value_from_opaque_storage",
    {
      kind: TypeKind.Function,
      name: "returns_concrete_value_from_opaque_storage",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [
      storage,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "storage"),
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new ReturnNode([4, 8], returned),
    ]),
  );
  new TypePropagator({}).propagate(fn);
  assert(
    "opaque pointer declaration remains authoritative",
    storage.typeDesc.name === "void *",
  );
  assert(
    "compatible concrete pointer values refine return use evidence",
    returned.typeInfo?.name === "const char *" &&
      fn.signature.returnType.name === "const char *",
  );

  const overwrittenStorage = new VariableDeclNode(
    [0, 0],
    "overwritten",
    voidPointer as any,
  );
  const overwrittenReturn = new VarRefExpr([8, 12], "overwritten");
  const overwrittenFn = new FunctionNode(
    [0, 12],
    "returns_last_opaque_value",
    {
      kind: TypeKind.Function,
      name: "returns_last_opaque_value",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], [
      overwrittenStorage,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "overwritten"),
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "overwritten"),
        new VarRefExpr([4, 8], "opaque", voidPointer),
      ),
      new ReturnNode([8, 12], overwrittenReturn),
    ]),
  );
  new TypePropagator({}).propagate(overwrittenFn);
  assert(
    "later opaque pointer writes kill earlier concrete evidence",
    overwrittenReturn.typeInfo?.name === "void *",
  );

  const sequentialStorage = new VariableDeclNode(
    [0, 0],
    "allocated",
    voidPointer as any,
  );
  const sequentialReturn = new VarRefExpr([8, 12], "allocated");
  const sequentialFn = new FunctionNode(
    [0, 12],
    "returns_last_allocated_value",
    {
      kind: TypeKind.Function,
      name: "returns_last_allocated_value",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], [
      sequentialStorage,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "allocated"),
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "allocated"),
        new CallExpr([4, 8], "calloc", [], voidPointer),
      ),
      new ReturnNode([8, 12], sequentialReturn),
    ]),
  );
  new TypePropagator({}).propagate(sequentialFn);
  assert(
    "a sequential allocator write replaces stale concrete evidence",
    sequentialReturn.typeInfo?.name === "void *",
  );

  const joinedStorage = new VariableDeclNode(
    [0, 0],
    "joined",
    voidPointer as any,
  );
  const joinLabel = new LabelNode([16, 16], "join_result");
  const joinedReturn = new VarRefExpr([16, 20], "joined");
  const joinedFn = new FunctionNode(
    [0, 20],
    "returns_direct_or_allocated_string",
    {
      kind: TypeKind.Function,
      name: "returns_direct_or_allocated_string",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 20], [
      joinedStorage,
      new IfNode(
        [0, 8],
        new VarRefExpr([0, 4], "has_direct_value"),
        new BlockNode([0, 8], [
          new AssignmentNode(
            [0, 4],
            new VarRefExpr([0, 4], "joined"),
            new VarRefExpr([0, 4], "text", charPointer),
          ),
          new GotoNode([4, 8], 16, "join_result"),
        ]),
      ),
      new AssignmentNode(
        [8, 12],
        new VarRefExpr([8, 12], "joined"),
        new CallExpr([8, 12], "calloc", [], voidPointer),
      ),
      joinLabel,
      new ReturnNode([16, 20], joinedReturn),
    ]),
  );
  new TypePropagator({}).propagate(joinedFn);
  assert(
    "label joins direct and allocated pointer paths",
    joinedReturn.typeInfo?.name === "const char *",
  );

  const nestedStorage = new VariableDeclNode(
    [0, 0],
    "nested",
    voidPointer as any,
  );
  const nestedReturn = new VarRefExpr([4, 8], "nested");
  const nestedFn = new FunctionNode(
    [0, 8],
    "returns_from_nested_block",
    {
      kind: TypeKind.Function,
      name: "returns_from_nested_block",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [
      nestedStorage,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "nested"),
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new IfNode(
        [4, 8],
        new VarRefExpr([4, 8], "condition"),
        new BlockNode([4, 8], [new ReturnNode([4, 8], nestedReturn)]),
      ),
    ]),
  );
  new TypePropagator({}).propagate(nestedFn);
  assert(
    "nested blocks inherit concrete pointer facts",
    nestedReturn.typeInfo?.name === "const char *",
  );

  const firstStorage = new VariableDeclNode(
    [0, 0],
    "first_storage",
    voidPointer as any,
  );
  const copiedStorage = new VariableDeclNode(
    [0, 0],
    "copied_storage",
    voidPointer as any,
  );
  const copiedReturn = new VarRefExpr([8, 12], "copied_storage");
  const copiedFn = new FunctionNode(
    [0, 12],
    "returns_copied_pointer_fact",
    {
      kind: TypeKind.Function,
      name: "returns_copied_pointer_fact",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 12], [
      firstStorage,
      copiedStorage,
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "first_storage"),
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new AssignmentNode(
        [4, 8],
        new VarRefExpr([4, 8], "copied_storage"),
        new VarRefExpr([4, 8], "first_storage"),
      ),
      new ReturnNode([8, 12], copiedReturn),
    ]),
  );
  new TypePropagator({}).propagate(copiedFn);
  assert(
    "concrete pointer facts flow through opaque pointer copies",
    copiedReturn.typeInfo?.name === "const char *",
  );

  const initializedReturn = new VarRefExpr([4, 8], "initialized");
  const initializedFn = new FunctionNode(
    [0, 8],
    "returns_initialized_pointer_fact",
    {
      kind: TypeKind.Function,
      name: "returns_initialized_pointer_fact",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [
      new VariableDeclNode(
        [0, 4],
        "initialized",
        voidPointer as any,
        new VarRefExpr([0, 4], "text", charPointer),
      ),
      new ReturnNode([4, 8], initializedReturn),
    ]),
  );
  new TypePropagator({}).propagate(initializedFn);
  assert(
    "declaration initializers contribute pointer facts",
    initializedReturn.typeInfo?.name === "const char *",
  );

  const nullReturn = new VarRefExpr([4, 8], "nullable_storage");
  const nullFn = new FunctionNode(
    [0, 8],
    "returns_null_opaque_pointer",
    {
      kind: TypeKind.Function,
      name: "returns_null_opaque_pointer",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [
      new VariableDeclNode(
        [0, 0],
        "nullable_storage",
        voidPointer as any,
      ),
      new AssignmentNode(
        [0, 4],
        new VarRefExpr([0, 4], "nullable_storage"),
        new ConstExpr([0, 4], 0),
      ),
      new ReturnNode([4, 8], nullReturn),
    ]),
  );
  new TypePropagator({}).propagate(nullFn);
  assert(
    "null assignments preserve an opaque pointer declaration",
    nullReturn.typeInfo?.name === "void *",
  );
}

// A textual literal containing "0" is data, not a null-pointer return.
{
  const stringPointer = typeInfoFromCType("char *")!;
  const literal = new ConstExpr([0, 4], "0", stringPointer);
  const fn = new FunctionNode(
    [0, 4],
    "returns_text_zero",
    {
      kind: TypeKind.Function,
      name: "returns_text_zero",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 4], [new ReturnNode([0, 4], literal)]),
  );
  new TypePropagator({ pointerBits: 32 }).propagate(fn);
  assert(
    "string literal zero participates in return inference",
    fn.signature.returnType.name === "char *",
  );
}

import { ArchModel } from "../src/arch/ArchUtils.ts";
{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "BP", reg: "anchor" }],
    reg_info: [{ name: "anchor", offset: 0, size: 64 }, {
      name: "rbp",
      offset: 64,
      size: 64,
    }],
  });
  const ptr = typeInfoFromCType("char *")!;
  function read(base: string, write?: number, bits?: number) {
    const r: [number, number] = [0, 4];
    const addr = (offset: number) =>
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, base),
        new ConstExpr(r, offset),
      );
    const dst = new MemExpr(r, addr(8), ptr);
    dst.toString = () => {
      throw Error("printed memory identity");
    };
    const load = new MemExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new ConstExpr(r, 8),
        new VarRefExpr(r, base),
      ),
      bits ? TypeInfo.integer(bits) : undefined,
    );
    const fn = new FunctionNode(
      r,
      "load",
      {
        kind: TypeKind.Function,
        name: "load",
        returnType: int32,
        parameters: [],
      },
      new BlockNode(r, [
        new AssignmentNode(r, dst, new VarRefExpr(r, "p", ptr)),
        ...(write === undefined ? [] : [
          new AssignmentNode(
            r,
            new MemExpr(r, addr(write), int32),
            new ConstExpr(r, 4),
          ),
        ]),
        new ReturnNode(r, load),
      ]),
    );
    new TypePropagator({ arch }).propagate(fn);
    return load.typeInfo?.name;
  }
  assert(
    "frame role and numeric offset identify a load across commuted addition",
    read("anchor") === "char *",
  );
  assert(
    "disjoint stores preserve the pointer",
    read("anchor", 16) === "char *",
  );
  assert(
    "partial overwrites invalidate the pointer",
    read("anchor", 12) !== "char *",
  );
  assert(
    "a smaller access cannot recover the pointer",
    read("anchor", undefined, 8) !== "char *",
  );
  assert(
    "the old frame spelling alone is not a role",
    read("rbp") !== "char *",
  );
}

{
  const byte = TypeInfo.integer(8, false);
  const addr = new UnaryExpr(
    [0, 1],
    UnaryOperator.AddressOf,
    new VarRefExpr([0, 1], "octet", byte),
  );
  const wide = new ConstExpr([1, 2], 0xffffffffffffffffn);
  const strict = new BinaryExpr(
    [2, 3],
    BinaryOperator.StrictEq,
    new ConstExpr([2, 3], 1),
    new ConstExpr([2, 3], 2),
  );
  const fn = new FunctionNode(
    [0, 3],
    "typed",
    {
      name: "typed",
      kind: TypeKind.Function,
      returnType: TypeInfo.boolean(),
      parameters: [],
    },
    new BlockNode([0, 3], [
      new ExprStmtNode([0, 1], addr),
      new ExprStmtNode([1, 2], wide),
      new ReturnNode([2, 3], strict),
    ]),
  );
  new TypePropagator({ pointerBits: 32 }).propagate(fn);
  assert(
    "address-of uses pointer width independently of the pointee",
    addr.typeInfo?.size === 32 && addr.typeInfo.underlyingType?.size === 8,
  );
  assert(
    "wide integer literals have a usable unsigned type",
    wide.typeInfo?.name === "uint64_t",
  );
  assert(
    "strict equality produces a boolean",
    strict.typeInfo?.name === "bool",
  );
}
