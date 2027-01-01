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

const int32 = TypeInfo.integer(32);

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

{
  const call = new CallExpr([0, 4], "readPointer", []);
  const caller = new FunctionNode([0, 4], "caller", {
    name: "caller",
    returnType: int32,
    parameters: [],
  }, new BlockNode([0, 4], [new ReturnNode([0, 4], call)]));
  new TypePropagator({
    pointerBits: 32,
    getFunctionType: () => ({
      returnType: { name: "char *" },
      args: [{ type: { name: "long", size: 32, signed: false } }],
    }),
  }).propagate(caller);
  assert(
    "object-shaped call results carry the target pointer width and pointee",
    call.typeInfo instanceof TypeInfo && call.typeInfo.size === 32 &&
      call.typeInfo.underlyingType?.name === "char" &&
      call.parameterTypes?.[0]?.size === 32 &&
      call.parameterTypes[0].signed === false,
  );
}

for (
  const marker of ["...", { type: "..." }, { type: { name: "..." } }, {
    name: "...",
  }]
) {
  const count = new VarRefExpr([0, 4], "count", int32);
  const call = new CallExpr([0, 4], "report", [
    new ConstExpr([0, 4], "%d"),
    count,
  ]);
  const caller = new FunctionNode([0, 4], "caller", {
    name: "caller",
    returnType: int32,
    parameters: [],
  }, new BlockNode([0, 4], [new ExprStmtNode([0, 4], call)]));
  new TypePropagator({
    getFunctionType: () => ({ ret: "int", args: [{ type: "char *" }, marker] }),
  }).propagate(caller);
  assert(
    "only fixed arguments provide call type evidence",
    call.parameterTypes?.length === 1 &&
      call.parameterTypes[0]?.isPointer === true &&
      count.typeInfo?.name === int32.name,
  );
}

// A declared (afvj-fact) type is authoritative: assignments of int32-typed
// values must not overwrite it.
const u64 = typeInfoFromCType("uint64_t")!;
const nDecl = new VariableDeclNode([0x200, 0x204], "n", u64, undefined);
const nRef = new VarRefExpr([0x204, 0x208], "n");
const nRet = new VarRefExpr([0x208, 0x20c], "n");
const fn2 = new FunctionNode(
  [0x200, 0x210],
  "keeper",
  {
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
  fn3.signature.returnType?.name === "bool",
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
    { name: "t", returnType: int32, parameters: [] },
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
    TypeInfo.integer(64),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Lt,
      new VarRefExpr([0, 0], "a"),
      new VarRefExpr([0, 0], "b"),
    ),
  );
  weakDecl.weakType = true;
  const strongDecl = new VariableDeclNode(
    [0, 0],
    "kept",
    TypeInfo.integer(64),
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
        name: "flags",
        returnType: int32,
        parameters: [],
      },
      new BlockNode([0, 4], [weakDecl, strongDecl]),
    ),
  );
  assert(
    "weak int decl initialized with a comparison becomes bool",
    weakDecl.typeInfo?.name === "bool",
  );
  assert(
    "authoritative int decl is not refined to bool",
    strongDecl.typeInfo?.name === "int64_t",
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
      TypeInfo.integer(64),
      lit,
    );
    decl.weakType = true;
    new TypePropagator({
      inferLiteralType: swift ? inferSwiftLiteralType : undefined,
    }).propagate(
      new FunctionNode(
        [0, 4],
        "s",
        {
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
    makeDecl(true).typeInfo?.name === "String",
  );
  assert(
    "the language-neutral propagator does not assume Swift literal types",
    makeDecl().typeInfo?.name !== "String",
  );
}

// A known callee prototype constrains a weak ABI-width parameter before the
// ordinary forward pass, including references that precede the call.
{
  const beforeCall = new VarRefExpr([0, 0], "arg1");
  const atCall = new VarRefExpr([0, 0], "arg1");
  const weakParameter = {
    name: "arg1",
    type: TypeInfo.integer(64),
    weakType: true,
  };
  const typedFunction = new FunctionNode(
    [0, 12],
    "uses_cf_string",
    {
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
      weakParameter.type.isPointer,
  );
  assert(
    "type constraints apply to parameter uses before and at the call",
    beforeCall.typeInfo?.name === "CFStringRef" &&
      atCall.typeInfo?.name === "CFStringRef",
  );

  const strongParameter = {
    name: "source",
    type: typeInfoFromCType("char *")!,
  };
  const strongFunction = new FunctionNode(
    [0, 4],
    "keeps_explicit_parameter",
    {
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
    type: TypeInfo.integer(64),
  };
  const strongVoidPointer = {
    name: "opaque",
    type: typeInfoFromCType("void *")!,
  };
  const strongTypesFunction = new FunctionNode(
    [0, 8],
    "keeps_explicit_integer_and_opaque_pointer",
    {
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
      type: TypeInfo.integer(64),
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
    type: TypeInfo.integer(64),
    weakType: true,
  };
  const aliasClobberFn = new FunctionNode(
    [0, 12],
    "alias_clobber",
    {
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
    type: TypeInfo.integer(64),
    weakType: true,
  };
  const unreachableArg = {
    name: "unreachable_arg",
    type: TypeInfo.integer(64),
    weakType: true,
  };
  const gotoRegister = new VariableDeclNode(
    [0, 0],
    "x0",
    TypeInfo.integer(64),
  );
  gotoRegister.weakType = true;
  const gotoConstraintFn = new FunctionNode(
    [0, 24],
    "goto_constraint_barrier",
    {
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
    TypeInfo.integer(64),
    new VarRefExpr([8, 12], "x0"),
  );
  resultDecl.weakType = true;
  const returnAliasFn = new FunctionNode(
    [0, 12],
    "return_alias_clobber",
    {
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
    resultDecl.typeInfo.name === "int64_t",
  );
}

// A dereference width constrains the source-level copy chain, without typing
// a reused raw register globally.
{
  const arg2 = {
    name: "arg2",
    type: TypeInfo.integer(64),
    weakType: true,
  };
  const saved = new VariableDeclNode(
    [0, 0],
    "saved_flag",
    TypeInfo.integer(64),
  );
  saved.weakType = true;
  const temporary = new VariableDeclNode(
    [0, 0],
    "x9",
    TypeInfo.integer(64),
  );
  temporary.weakType = true;
  const fn = new FunctionNode(
    [0, 16],
    "writes_flag",
    {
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
    arg2.type.name === "uint8_t *" && saved.typeInfo.name === "uint8_t *",
  );
  assert(
    "path-local pointer inference does not globally type a raw register",
    temporary.typeInfo.name === "int64_t",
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
        name: control instanceof BreakNode ? "break_flow" : "continue_flow",
        returnType: int32,
        parameters: [],
      },
      new BlockNode([0, 16], [
        new VariableDeclNode(
          [0, 0],
          "loop_value",
          voidPointer,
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
    voidPointer,
  );
  const returned = new VarRefExpr([4, 8], "storage");
  const fn = new FunctionNode(
    [0, 8],
    "returns_concrete_value_from_opaque_storage",
    {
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
    storage.typeInfo.name === "void *",
  );
  assert(
    "compatible concrete pointer values refine return use evidence",
    returned.typeInfo?.name === "const char *" &&
      fn.signature.returnType.name === "const char *",
  );

  const overwrittenStorage = new VariableDeclNode(
    [0, 0],
    "overwritten",
    voidPointer,
  );
  const overwrittenReturn = new VarRefExpr([8, 12], "overwritten");
  const overwrittenFn = new FunctionNode(
    [0, 12],
    "returns_last_opaque_value",
    {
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
    voidPointer,
  );
  const sequentialReturn = new VarRefExpr([8, 12], "allocated");
  const sequentialFn = new FunctionNode(
    [0, 12],
    "returns_last_allocated_value",
    {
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
    voidPointer,
  );
  const joinLabel = new LabelNode([16, 16], "join_result");
  const joinedReturn = new VarRefExpr([16, 20], "joined");
  const joinedFn = new FunctionNode(
    [0, 20],
    "returns_direct_or_allocated_string",
    {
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
    voidPointer,
  );
  const nestedReturn = new VarRefExpr([4, 8], "nested");
  const nestedFn = new FunctionNode(
    [0, 8],
    "returns_from_nested_block",
    {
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
    voidPointer,
  );
  const copiedStorage = new VariableDeclNode(
    [0, 0],
    "copied_storage",
    voidPointer,
  );
  const copiedReturn = new VarRefExpr([8, 12], "copied_storage");
  const copiedFn = new FunctionNode(
    [0, 12],
    "returns_copied_pointer_fact",
    {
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
      name: "returns_initialized_pointer_fact",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [
      new VariableDeclNode(
        [0, 4],
        "initialized",
        voidPointer,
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
      name: "returns_null_opaque_pointer",
      returnType: int32,
      parameters: [],
    },
    new BlockNode([0, 8], [
      new VariableDeclNode(
        [0, 0],
        "nullable_storage",
        voidPointer,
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

// A dereference nested in a loop can constrain a register copied outside it,
// provided every update preserves the byte address.
for (
  const mode of [
    "advance",
    "retreat",
    "reused",
    "wide",
    "declared",
    "reassigned",
  ]
) {
  const arg = {
    name: "input",
    type: TypeInfo.integer(64),
    weakType: mode !== "declared",
  };
  const at: [number, number] = [0, 4];
  const cursor = () => new VarRefExpr(at, "x9");
  const decl = new VariableDeclNode(
    at,
    "x9",
    TypeInfo.integer(64),
    new VarRefExpr(at, arg.name),
  );
  decl.weakType = true;
  const step = new AssignmentNode(
    at,
    cursor(),
    new BinaryExpr(
      at,
      mode === "retreat" ? BinaryOperator.Sub : BinaryOperator.Add,
      cursor(),
      new ConstExpr(at, 1),
    ),
  );
  const loop = new LoopNode(
    at,
    LoopType.While,
    undefined,
    new ConstExpr(at, 1),
    undefined,
    new BlockNode(at, [
      new AssignmentNode(
        at,
        new VarRefExpr(at, "sample"),
        new MemExpr(
          at,
          cursor(),
          TypeInfo.integer(mode === "wide" ? 32 : 8, false),
        ),
      ),
      step,
    ]),
  );
  const body = new BlockNode(at, [decl, loop]);
  if (mode === "reused" || mode === "reassigned") {
    body.statements.push(
      new AssignmentNode(
        at,
        mode === "reused" ? cursor() : new VarRefExpr(at, arg.name),
        new ConstExpr(at, 9),
      ),
    );
  }
  const fn = new FunctionNode(at, "scan", {
    name: "scan",
    returnType: int32,
    parameters: [arg],
  }, body);
  new TypePropagator({ isRegister: (name) => name === "x9" }).propagate(fn);
  const pointer = mode === "advance" || mode === "retreat";
  assert(
    "loop byte cursor " + mode,
    !!arg.type.isPointer === pointer && !!decl.typeInfo.isPointer === pointer,
  );
}

for (
  const mode of [
    "mixed",
    "extended",
    "strong",
    "pointer",
    "zero",
    "local",
    "mask",
    "test",
    "step",
    "strongMask",
  ]
) {
  const r: [number, number] = [0, 4], name = mode === "local" ? "local" : "rax";
  const ptr = typeInfoFromCType("FILE *")!;
  const reg = new VariableDeclNode(
    r,
    name,
    ptr,
    new CallExpr(r, "open_stream", [], ptr),
  );
  reg.weakType = mode !== "strong" && mode !== "strongMask";
  const value = mode === "mask" || mode === "strongMask"
    ? new BinaryExpr(
      r,
      BinaryOperator.Or,
      new VarRefExpr(r, "status"),
      new ConstExpr(r, 1),
    )
    : mode === "test"
    ? new BinaryExpr(
      r,
      BinaryOperator.Eq,
      new VarRefExpr(r, "status"),
      new ConstExpr(r, 2),
    )
    : mode === "step"
    ? new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, name),
      new ConstExpr(r, 1),
    )
    : mode === "pointer"
    ? new CallExpr(r, "open_stream", [], ptr)
    : mode === "zero"
    ? new ConstExpr(r, 0)
    : new MemExpr(r, new VarRefExpr(r, "buf"), TypeInfo.integer(8, false));
  const body = new BlockNode(r, [
    reg,
    new AssignmentNode(
      r,
      new VarRefExpr(r, name),
      mode === "extended"
        ? new BinaryExpr(r, BinaryOperator.SignExt, value, new ConstExpr(r, 8))
        : value,
    ),
  ]);
  const f = new FunctionNode(r, "load", {
    name: "load",
    parameters: [],
    returnType: int32,
  }, body);
  new TypePropagator({ isRegister: (n) => n === "rax" }).propagate(f);
  assert(
    "storage after a pointer return " + mode,
    reg.typeInfo.name ===
      (["mixed", "extended", "mask", "test"].includes(mode)
        ? "uintptr_t"
        : ptr.name),
  );
}

for (
  const [weak, width, load, expected] of [
    [true, 64, 64, 64],
    [true, 64, 32, 32],
    [false, 64, 64, 32],
    [true, 32, 64, 32],
  ] as const
) {
  const saved = new VariableDeclNode(
    [0, 0],
    "r",
    int32,
    new VarRefExpr([0, 0], "arg", int32),
  );
  saved.weakType = weak;
  const reload = new AssignmentNode(
    [4, 8],
    new VarRefExpr([4, 8], "r"),
    new MemExpr(
      [4, 8],
      new VarRefExpr([4, 8], "p"),
      TypeInfo.integer(load, false),
    ),
  );
  new TypePropagator({
    isRegister: (name) => name === "r",
    registerBitWidth: () => width,
  }).propagate(
    new FunctionNode([0, 8], "reuse", {
      name: "reuse",
      returnType: int32,
      parameters: [{ name: "arg", type: int32 }],
    }, new BlockNode([0, 8], [saved, reload])),
  );
  assert(
    `reused register after ${load}-bit load (weak=${weak}, width=${width})`,
    saved.typeInfo.size === expected,
  );
}

// glibc __overflow(FILE *, int) and the flag predicate share a spelling.
for (const intrinsic of [true, false]) {
  const input = { name: "arg", type: TypeInfo.integer(64), weakType: true };
  const lhs = new VarRefExpr([0, 4], "arg");
  const rhs = new ConstExpr([0, 4], 1);
  const call = new CallExpr(
    [0, 4],
    "__overflow",
    intrinsic
      ? [new BinaryExpr([0, 4], BinaryOperator.Add, lhs, rhs)]
      : [lhs, rhs],
    intrinsic ? TypeInfo.boolean() : undefined,
  );
  if (intrinsic) call.callKind = "pure-intrinsic";
  let queried = false;
  new TypePropagator({
    getFunctionType: () => {
      queried = true;
      return { ret: "int", args: [{ type: "FILE *" }, { type: "int" }] };
    },
    parseType: (name) => typeInfoFromCType(String(name)),
  }).propagate(
    new FunctionNode([0, 4], "collision", {
      name: "collision",
      returnType: int32,
      parameters: [input],
    }, new BlockNode([0, 4], [new ReturnNode([0, 4], call)])),
  );
  assert(
    "only external __overflow uses the stdio prototype, intrinsic=" + intrinsic,
    intrinsic
      ? !queried && !input.type.isPointer && call.typeInfo?.name === "bool"
      : queried && input.type.isPointer,
  );
}

for (const viaRegister of [false, true]) {
  for (const init of [false, true]) {
    const range: [number, number] = [0, 4];
    const source = new VariableDeclNode(range, "value", int32);
    source.weakType = true;
    const dest = new VariableDeclNode(range, "byte", new TypeInfo("char", 8));
    const read = () => new VarRefExpr(range, "value", int32);
    const ref = viaRegister ? new VarRefExpr(range, "rax", int32) : read();
    if (init) dest.initializer = ref;
    const body = new BlockNode(range, [
      source,
      ...(viaRegister
        ? [new AssignmentNode(range, new VarRefExpr(range, "rax"), read())]
        : []),
      dest,
      ...init
        ? []
        : [new AssignmentNode(range, new VarRefExpr(range, "byte"), ref)],
      new ReturnNode(range, read()),
    ]);
    const fn = new FunctionNode(range, "copy", {
      name: "copy",
      parameters: [],
      returnType: int32,
    }, body);
    new TypePropagator({ isRegister: (n) => n === "rax" }).propagate(fn);
    assert(
      "narrow copy leaves its producer full width " + viaRegister + " " + init,
      source.typeInfo.size === 32 && dest.typeInfo.size === 8,
    );
  }
}

for (const bits of [32, 64]) {
  const range: [number, number] = [4, 8];
  const type = TypeInfo.array(new TypeInfo("char", 8), 128);
  const buffer = new VariableDeclNode(range, "buffer", type);
  const value = new VarRefExpr(range, "buffer", type);
  const copy = new AssignmentNode(range, new VarRefExpr(range, "reg"), value);
  const saved = new VariableDeclNode(
    range,
    "saved",
    TypeInfo.integer(bits),
    new VarRefExpr(range, "reg"),
  );
  saved.weakType = true;
  const fn = new FunctionNode(range, "format", {
    name: "format",
    returnType: int32,
    parameters: [],
  }, new BlockNode(range, [buffer, copy, saved]));
  new TypePropagator({ pointerBits: bits, isRegister: (n) => n === "reg" })
    .propagate(fn);
  assert(
    "a saved buffer address decays to an element pointer at " + bits + " bits",
    saved.typeInfo.name === "char *" && saved.typeInfo.size === bits &&
      buffer.typeInfo.isArray && buffer.typeInfo.arraySize === 128,
  );
}
