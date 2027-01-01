// Focused tests for the native C++ renderer (`pdqe.lang=cpp`).

import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemExpr,
  ReturnNode,
  ThrowNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverCPlusPlusRuntimeSemantics } from "../src/semantics/CPlusPlus.ts";
import {
  CPlusPlusFunctionFact,
  cPlusPlusIdentifier,
  parseCPlusPlusSignature,
  splitCPlusPlusParameters,
} from "../src/semantics/CPlusPlusTypes.ts";
import { streamOperator } from "../src/semantics/CPlusPlusStreams.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];

{
  const byte = new TypeInfo("uint8_t", 8);
  const memory = (name: string, offset: number) =>
    new MemExpr(
      range,
      new BinaryExpr(
        range,
        BinaryOperator.Add,
        new VarRefExpr(range, name),
        new ConstExpr(range, offset),
      ),
      byte,
    );
  const fn = new FunctionNode(
    range,
    "write_fields",
    {
      name: "write_fields",
      returnType: { name: "void" },
      parameters: [
        { name: "object", type: { name: "Device*" } },
        { name: "offset", type: { name: "int&" } },
      ],
    } as any,
    new BlockNode(range, [
      new AssignmentNode(range, memory("object", 4), new ConstExpr(range, 7)),
      new AssignmentNode(
        range,
        new MemExpr(range, new VarRefExpr(range, "offset"), byte),
        new ConstExpr(range, 8),
      ),
    ]),
  );
  const text = new CPlusPlusCodeGenerator().generateFunction(fn);
  assert(
    "opaque object offsets use bytes and stores retain the decoded width",
    text.includes(
      "reinterpret_cast<uint8_t *>(object)[4] = 7;",
    ),
  );
  assert(
    "partial accesses through a reference retain the width and address of its referent",
    text.includes(
      "reinterpret_cast<uint8_t *>(&offset)[0] = 8;",
    ),
  );
}

{
  const fn = new FunctionNode(
    range,
    "copy_ref",
    {
      name: "copy_ref",
      returnType: { name: "void" },
      parameters: [
        { name: "offset", type: { name: "int&" } },
        { name: "pointer", type: { name: "int*" } },
      ],
    } as any,
    new BlockNode(range, [
      new AssignmentNode(
        range,
        new MemExpr(
          range,
          new VarRefExpr(range, "offset"),
          TypeInfo.integer(32),
        ),
        new MemExpr(
          range,
          new VarRefExpr(range, "pointer"),
          TypeInfo.integer(32),
        ),
      ),
    ]),
  );
  const text = new CPlusPlusCodeGenerator().generateFunction(fn);
  assert(
    "ABI dereferences of references become lvalues while pointers retain dereferences",
    text.includes("offset = *(pointer);") && !text.includes("*(offset)"),
  );
}

function method(
  addr: number,
  signature: string,
  owner?: string,
  flags: string[] = [],
): CPlusPlusFunctionFact {
  const parsed = parseCPlusPlusSignature(signature, owner);
  if (!parsed) throw new Error(`cannot parse test signature ${signature}`);
  return {
    addr,
    ...parsed,
    flags,
    isStatic: flags.includes("static"),
    isVirtual: flags.includes("virtual"),
  };
}

{
  const args = [new VarRefExpr(range, "out"), new ConstExpr(range, "text")];
  const counted = method(
    0,
    "std::__1::__put_character_sequence<char>(std::ostream&, char const*, unsigned long)",
  );
  assert(
    "only full counted literals become stream insertions",
    streamOperator(counted, [...args, new ConstExpr(range, 4)]) === "<<" &&
      !streamOperator(counted, [...args, new ConstExpr(range, 2)]),
  );
  assert(
    "unrelated shifts and custom streams are not standard insertions",
    !streamOperator(method(0, "Bits::operator<<(int)"), args) &&
      !streamOperator(method(0, "other::operator<<(std::ostream&, int)"), args),
  );
}

const facts = [
  method(0x1000, "area(int) const", "geometry::Shape", ["virtual"]),
  method(0x1100, "Rectangle(int, int)", "geometry::Rectangle", [
    "constructor",
  ]),
  method(0x1200, "~Rectangle()", "geometry::Rectangle", ["destructor"]),
  method(0x1300, "invalid_argument(char const*)", "std::invalid_argument", [
    "constructor",
  ]),
];

{
  const fn = new FunctionNode(
    range,
    "select_value",
    {
      name: "select_value",
      returnType: { name: "int32_t" },
      parameters: [{
        name: "value",
        type: new TypeInfo("int", 0),
        storage: "r0",
      }],
    } as any,
    new BlockNode(range, [
      new VariableDeclNode(range, "r0", TypeInfo.integer(32) as any),
      new ReturnNode(range, new VarRefExpr(range, "r0")),
    ]),
  );
  const text = new CPlusPlusCodeGenerator().generateFunction(fn);
  assert(
    "a conditionally overwritten register starts with its incoming argument value",
    text.includes("int32_t r0 = value;") && text.includes("return r0;"),
  );
}
const resolve = (addr: number | undefined, name: string) =>
  facts.find((fact) => fact.addr === addr) ||
  facts.find((fact) => fact.qualifiedName === name || fact.signature === name);

{
  const fn = new FunctionNode(
    range,
    "geometry::Shape::area",
    {
      name: "area",
      returnType: { name: "int32_t" },
      parameters: [
        { name: "this", type: { name: "geometry::Shape *" }, storage: "r0" },
        { name: "scale", type: new TypeInfo("int", 0), storage: "r1" },
      ],
    } as any,
    new BlockNode(range, [
      new VariableDeclNode(
        range,
        "r0",
        TypeInfo.integer(32) as any,
        new ConstExpr(range, 9),
      ),
      new VariableDeclNode(
        range,
        "r1",
        TypeInfo.integer(32) as any,
        new ConstExpr(range, 10),
      ),
      new ReturnNode(
        range,
        new BinaryExpr(
          range,
          BinaryOperator.Add,
          new VarRefExpr(range, "r0"),
          new VarRefExpr(range, "r1"),
        ),
      ),
    ]),
  );
  const text = new CPlusPlusCodeGenerator(true, resolve).generateFunction(fn);
  assert(
    "reused ABI registers do not overwrite this or source parameters",
    text.includes("int32_t r0 = 9;") && text.includes("int32_t r1 = 10;") &&
      text.includes("return (r0 + r1);") && !text.includes("this =") &&
      !text.includes("scale ="),
  );
}

{
  const cmp = method(0x1000, "operator==(Shape const&) const", "Shape");
  const v = (name: string) => new VarRefExpr(range, name);
  const local = (name: string, from: string) =>
    new VariableDeclNode(
      range,
      name,
      TypeInfo.integer(64) as any,
      v(from),
    );
  const read = (name: string) =>
    new MemExpr(range, v(name), new TypeInfo("uint64_t", 64));
  const fn = new FunctionNode(
    range,
    cmp.qualifiedName,
    {
      name: cmp.name,
      returnType: { name: "uint64_t" },
      parameters: [{ name: "this", type: { name: "Shape *" } }, {
        name: "other",
        type: { name: "void *" },
      }],
    } as any,
    new BlockNode(range, [
      local("slot", "this"),
      local("rhs", "other"),
      local("x8", "slot"),
      new AssignmentNode(range, v("x8"), read("slot")),
      new AssignmentNode(range, v("x8"), v("rhs")),
      new ReturnNode(range, read("rhs")),
    ]),
  );
  const text = new CPlusPlusCodeGenerator(true, () => cmp).generateFunction(fn);
  assert(
    "mutable receiver copies keep their own storage",
    text.includes("int64_t x8 = reinterpret_cast<uintptr_t>(this);") &&
      text.includes("x8 = reinterpret_cast<uintptr_t>(&other);") &&
      !text.includes("this ="),
  );
  assert(
    "const receiver and reference spills preserve the pointee qualifier",
    text.includes("x8 = reinterpret_cast<const uint64_t *>(this)[0];") &&
      text.includes("return reinterpret_cast<const uint64_t *>(&other)[0];") &&
      !/\b(slot|rhs)\b/.test(text),
  );
}

assert(
  "cpp is an advertised output language",
  new Config().getOptions("lang")?.includes("cpp") === true,
);
assert(
  "nested templates and function types remain individual parameters",
  splitCPlusPlusParameters(
    "std::array<int, 2> const&, void (*)(int, int), std::pair<int, long>",
  ).join("|") ===
    "std::array<int, 2> const&|void (*)(int, int)|std::pair<int, long>",
);
assert(
  "unqualified class names retain their first letter for constructor matching",
  parseCPlusPlusSignature("Pair(int, int)", "Pair")?.isConstructor === true &&
    parseCPlusPlusSignature("air(int) const", "Pair")?.isConstructor ===
      false &&
    parseCPlusPlusSignature("Pair(int, int)", "geo::Pair")?.isConstructor ===
      true,
);
const specialization = parseCPlusPlusSignature(
  "std::pair<int, long> lab::map<lab::Box<int, 3> >(int)",
);
assert(
  "a specialization's return type and inner scopes stay out of its name",
  specialization?.returnType === "std::pair<int, long>" &&
    specialization.qualifiedName === "lab::map<lab::Box<int, 3> >" &&
    specialization.name === "map<lab::Box<int, 3> >",
);
assert(
  "template constructors and conversion operators keep their owner",
  parseCPlusPlusSignature("Box(int)", "lab::Box<lab::Tag, 3>")
        ?.isConstructor === true &&
    parseCPlusPlusSignature("operator std::string() const", "lab::Box<int>")
        ?.qualifiedName ===
      "lab::Box<int>::operator std::string",
);
const parsed = parseCPlusPlusSignature(
  "area(std::array<int, 2> const&, void (*)(int, int)) const",
  "geometry::Shape",
);
assert(
  "global C++ operators keep their complete unqualified name",
  parseCPlusPlusSignature("operator new[](unsigned int)")?.name ===
    "operator new[]",
);
assert(
  "demangled method signatures retain owner, parameters, and const",
  parsed?.qualifiedName === "geometry::Shape::area" &&
    parsed.parameterTypes.length === 2 && parsed.isConst,
);
assert(
  "destructors and operators remain legal C++ identifiers",
  cPlusPlusIdentifier("~Rectangle") === "~Rectangle" &&
    cPlusPlusIdentifier("operator+") === "operator+",
);

// The implicit receiver is removed from the source signature, while the
// demangler's source parameter type and trailing const qualifier win over ABI
// integer guesses.
{
  const dispatch = new CallExpr(range, "x8", [
    new VarRefExpr(range, "self"),
    new VarRefExpr(range, "scale"),
  ]);
  dispatch.receiver = new VarRefExpr(range, "self");
  dispatch.cPlusPlusVirtualCall = {
    owner: "geometry::Shape",
    method: "area",
    vtableOffset: 16,
  };
  const fn = new FunctionNode(
    range,
    "sym.geometry__Shape__area",
    {
      name: "area",
      returnType: { name: "int" },
      parameters: [
        { name: "self", type: { name: "geometry::Shape *" }, storage: "x0" },
        { name: "scale", type: { name: "int64_t" }, storage: "x1" },
      ],
    } as any,
    new BlockNode(range, [new ReturnNode(range, dispatch)]),
  );
  const text = new CPlusPlusCodeGenerator(true, resolve).generateFunction(fn);
  assert(
    "instance methods use source C++ signatures",
    text.startsWith("int geometry::Shape::area(int scale) const {") &&
      !text.includes("self"),
  );
  assert(
    "vtable dispatch becomes a virtual member call",
    text.includes("return this->area(scale);") && !text.includes("(*x8)"),
  );
  const override = method(0x1000, "area(int) const", "geometry::Square", [
    "private",
    "virtual",
    "const",
  ]);
  const base = method(0x3000, "area(int) const", "geometry::Shape", [
    "protected",
    "virtual",
    "const",
  ]);
  const direct = new CallExpr(range, base.qualifiedName, dispatch.args);
  direct.targetAddr = base.addr;
  fn.body.statements = [new ReturnNode(range, direct)];
  const qualified = new CPlusPlusCodeGenerator(
    true,
    (addr) => addr === base.addr ? base : override,
  ).generateFunction(fn);
  assert(
    "a direct call inside a private override selects the base implementation",
    qualified.includes("/* private, virtual */") &&
      qualified.includes("return geometry::Shape::area(scale);") &&
      !qualified.includes("this->area"),
  );
}

{
  const cleanup = new CallExpr(range, "release", [], new TypeInfo("void", 0));
  const fn = new FunctionNode(range, "drop", {
    name: "drop",
    returnType: new TypeInfo("void", 0),
    parameters: [],
  }, new BlockNode(range, [new ReturnNode(range, cleanup)]));
  for (
    const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]
  ) {
    const text = generator.generateFunction(fn);
    assert(
      "a void tail call preserves the call and the exit",
      text.startsWith("void drop()") &&
        text.includes("release();\n    return;"),
    );
  }
  cleanup.typeInfo = undefined;
  assert(
    "unknown tail results can still infer auto",
    new CPlusPlusCodeGenerator().generateFunction(fn).startsWith("auto drop()"),
  );
}

// Constructors have no return type and machine return-value artifacts cannot
// become illegal `return expression;` statements in a constructor.
{
  const constructorRange: [number, number] = [0x1100, 0x1110];
  const fn = new FunctionNode(
    constructorRange,
    "sym.geometry__Rectangle__Rectangle",
    {
      name: "Rectangle",
      returnType: { name: "void" },
      parameters: [
        { name: "x0", type: { name: "geometry::Rectangle *" } },
        { name: "width", type: new TypeInfo("int", 0) },
        { name: "height", type: new TypeInfo("int", 0) },
      ],
    } as any,
    new BlockNode(constructorRange, [
      new ReturnNode(constructorRange, new VarRefExpr(constructorRange, "x0")),
    ]),
  );
  const text = new CPlusPlusCodeGenerator(true, resolve).generateFunction(fn);
  assert(
    "constructors omit return types and implicit receivers",
    text.startsWith(
      "geometry::Rectangle::Rectangle(int width, int height) {",
    ) &&
      !text.startsWith("void "),
  );
  assert(
    "constructor return artifacts become an empty return",
    text.includes("return;") && !text.includes("return this;"),
  );
  fn.body.statements = [
    new ReturnNode(
      constructorRange,
      new CallExpr(constructorRange, "init", []),
    ),
  ];
  const delegated = new CPlusPlusCodeGenerator(true, resolve).generateFunction(
    fn,
  );
  assert(
    "a constructor tail call still executes",
    delegated.includes("init();\n    return;"),
  );
}

// Native exception-table types are retained in source catch syntax. A cleanup
// action is an unconditional catch with a rethrow.
{
  const typed = new TryNode(
    range,
    new BlockNode(range, [
      new ExprStmtNode(range, new CallExpr(range, "work", [])),
    ]),
    "error",
    new BlockNode(range, [
      new ExprStmtNode(range, new CallExpr(range, "recover", [])),
    ]),
    undefined,
    [{ kind: "catch", type: "std::invalid_argument" }],
  );
  const cleanup = new TryNode(
    range,
    new BlockNode(range, [
      new ExprStmtNode(range, new CallExpr(range, "work", [])),
    ]),
    "error",
    new BlockNode(range, [
      new ExprStmtNode(range, new CallExpr(range, "cleanup", [])),
    ]),
    undefined,
    [{ kind: "cleanup" }],
  );
  const generator = new CPlusPlusCodeGenerator(true, resolve);
  const typedText = generator.generateStatement(typed, 0);
  const cleanupText = generator.generateStatement(cleanup, 0);
  assert(
    "typed LSDA actions render typed C++ catches",
    typedText.includes("catch (const std::invalid_argument &error)"),
  );
  assert(
    "cleanup LSDA actions render catch-all rethrows",
    cleanupText.includes("catch (...)") && cleanupText.includes("throw;"),
  );
}

// Itanium runtime allocation + constructor + throw is one source throw. The
// cleanup helpers are compiler machinery and disappear.
{
  const allocation = new CallExpr(range, "sym.imp.__cxa_allocate_exception", [
    new ConstExpr(range, 16),
  ]);
  const constructor = new CallExpr(
    range,
    "sym.std__invalid_argument__invalid_argument",
    [allocation, new ConstExpr(range, "bad width")],
  );
  constructor.targetAddr = 0x1300;
  const body = new BlockNode(range, [
    new ExprStmtNode(range, constructor),
    new ExprStmtNode(range, new CallExpr(range, "sym.imp.__cxa_throw", [])),
    new ExprStmtNode(
      range,
      new CallExpr(range, "sym.imp.__cxa_begin_catch", []),
    ),
    new ExprStmtNode(
      range,
      new CallExpr(range, "sym.imp.__cxa_end_catch", []),
    ),
  ]);
  recoverCPlusPlusRuntimeSemantics(body, resolve);
  assert(
    "Itanium exception construction becomes one throw node",
    body.statements.length === 1 && body.statements[0].kind === AstKind.Throw,
  );
  const thrown = body.statements[0] as ThrowNode;
  assert(
    "the lifted throw retains the source exception type and arguments",
    thrown.expr.kind === AstKind.Call &&
      (thrown.expr as CallExpr).func === "std::invalid_argument" &&
      (thrown.expr as CallExpr).args.length === 1,
  );
}

// Compilers set up the typeinfo and destructor registers between construction
// and __cxa_throw. Those ABI-only assignments must not prevent source throw
// recovery. A thread-pointer intrinsic needs no ABI call, whereas an
// ordinary function with the same spelling must block recovery.
for (const kind of ["plain", "intrinsic", "ordinary"]) {
  const allocation = new CallExpr(range, "sym.imp.__cxa_allocate_exception", [
    new ConstExpr(range, 16),
  ]);
  const constructor = new CallExpr(
    range,
    "sym.std__invalid_argument__invalid_argument",
    [allocation, new ConstExpr(range, "bad height")],
  );
  constructor.targetAddr = 0x1300;
  const body = new BlockNode(range, [
    new ExprStmtNode(range, constructor),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "x1"),
      new VarRefExpr(range, "typeinfo"),
    ),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "x2"),
      new VarRefExpr(range, "destructor"),
    ),
    new ExprStmtNode(range, new CallExpr(range, "sym.imp.__cxa_throw", [])),
  ]);
  if (kind !== "plain") {
    const pointer = new CallExpr(range, "__builtin_thread_pointer", []);
    if (kind === "intrinsic") {
      pointer.callKind = "pure-intrinsic";
      pointer.machineClobbers = [];
    }
    body.statements.splice(
      1,
      0,
      new AssignmentNode(
        range,
        new VarRefExpr(range, "x3"),
        new MemExpr(range, pointer),
      ),
    );
  }
  recoverCPlusPlusRuntimeSemantics(body, resolve);
  if (kind === "ordinary") {
    assert(
      "throw recovery keeps an intervening ordinary call",
      body.statements.length === 5 &&
        body.statements[1] instanceof AssignmentNode,
    );
    continue;
  }
  assert(
    "throw recovery tolerates intervening ABI register setup",
    body.statements.length === 1 && body.statements[0].kind === AstKind.Throw &&
      ((body.statements[0] as ThrowNode).expr as CallExpr).args[0]
          .toString() === '"bad height"',
  );
}

// A raw typeinfo relocation can be the only indication that a small
// integer is not an int. A different store width or pointer is a mismatch.
{
  const diagnostics: string[] = [];
  function scalar(type: string | number, object = "x0") {
    const pointer = new VarRefExpr(range, "x0");
    const body = new BlockNode(range, [
      new VariableDeclNode(
        range,
        "x0",
        new TypeInfo("void *", 64),
        new CallExpr(range, "__cxa_allocate_exception", [
          new ConstExpr(range, 1),
        ]),
      ),
      new AssignmentNode(
        range,
        new MemExpr(range, pointer, new TypeInfo("uint8_t", 8)),
        new ConstExpr(range, 1),
      ),
      new ExprStmtNode(
        range,
        new CallExpr(range, "__cxa_throw", [
          new VarRefExpr(range, object),
          typeof type === "number"
            ? new ConstExpr(range, type)
            : new VarRefExpr(range, type),
          new ConstExpr(range, 0),
        ]),
      ),
    ]);
    recoverCPlusPlusRuntimeSemantics(
      body,
      resolve,
      undefined,
      diagnostics,
      (addr) => addr === 0x3000 ? "obj.typeinfo_for_bool" : null,
    );
    return body.statements;
  }
  const unknown = scalar("x1");
  assert(
    "unresolved exceptions keep the runtime call",
    diagnostics.length === 1 &&
      /^\/\* reflow: unresolved C\+\+ .* \*\/$/.test(diagnostics[0]) &&
      unknown.length === 3 &&
      unknown[2] instanceof ExprStmtNode &&
      unknown[2].expr instanceof CallExpr &&
      unknown[2].expr.func === "__cxa_throw",
  );
  assert(
    "only exact typeinfo addresses identify scalar exceptions",
    scalar(0x3000)[0] instanceof ThrowNode && scalar(0x3001).length === 3,
  );
  const bool = scalar("reloc._ZTIb");
  assert(
    "the exception type determines the scalar conversion",
    bool.length === 1 && bool[0] instanceof ThrowNode &&
      bool[0].expr.typeInfo?.name === "bool",
  );
  assert(
    "a byte store cannot initialize a double exception",
    scalar("reloc.typeinfo_for_double").length === 3,
  );
  assert(
    "a store to a different object does not identify a thrown value",
    scalar("reloc._ZTIb", "x19").length === 3,
  );
}

// A value return whose width is provable from its leaves (integer constants,
// sized loads) names the integer type instead of hiding it behind auto.
{
  const fn = new FunctionNode(
    range,
    "mystery",
    {
      name: "mystery",
      returnType: { name: "void" },
      parameters: [],
    } as any,
    new BlockNode(range, [
      new ReturnNode(
        range,
        new BinaryExpr(
          range,
          BinaryOperator.Add,
          new ConstExpr(range, 1),
          new ConstExpr(range, 2),
        ),
      ),
    ]),
  );
  const text = new CPlusPlusCodeGenerator(true).generateFunction(fn);
  assert(
    "integer-width value returns name the int type",
    text.startsWith("int mystery() {") && text.includes("return (1 + 2);"),
  );
}

// Unknown value returns use C++ return-type deduction, which is valid source
// and avoids claiming that a value-returning function is void.
{
  const fn = new FunctionNode(
    range,
    "mystery2",
    {
      name: "mystery2",
      returnType: { name: "void" },
      parameters: [],
    } as any,
    new BlockNode(range, [
      new ReturnNode(range, new VarRefExpr(range, "opaque")),
    ]),
  );
  const text = new CPlusPlusCodeGenerator(true).generateFunction(fn);
  assert(
    "value-returning functions with unknown types use auto",
    text.startsWith("auto mystery2() {"),
  );
}

console.log("cplusplus-codegen: all assertions passed");

for (const prefix of ["sym.imp.cxa_", "sym.imp.___cxa_"]) {
  const allocation = new CallExpr(range, prefix + "allocate_exception", [
    new ConstExpr(range, 16),
  ]);
  const constructor = new CallExpr(
    range,
    "sym.std__invalid_argument__invalid_argument",
    [allocation, new ConstExpr(range, "bad")],
  );
  constructor.targetAddr = 0x1300;
  const body = new BlockNode(range, [
    new ExprStmtNode(range, constructor),
    new ExprStmtNode(range, new CallExpr(range, prefix + "throw", [])),
  ]);
  recoverCPlusPlusRuntimeSemantics(body, resolve);
  assert(
    `normalizes platform runtime symbol ${prefix}`,
    body.statements.length === 1 && body.statements[0].kind === AstKind.Throw,
  );
}

{
  const callback = new CallExpr(range, "sym.imp.__cxa_end_catch", []);
  callback.callee = new VarRefExpr(range, "callback");
  const body = new BlockNode(range, [new ExprStmtNode(range, callback)]);
  recoverCPlusPlusRuntimeSemantics(body, resolve);
  assert(
    "a callable sharing a runtime raw name is not deleted",
    body.statements.length === 1 &&
      (body.statements[0] as ExprStmtNode).expr === callback,
  );
}
