import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { typeInfoFromCType } from "../src/types/CTypeParser.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import {
  rewriteTypedMemoryAccess,
  structAccess,
} from "../src/structurer/TypedMemoryAccess.ts";
import {
  type StructLayouts,
  structLayoutsFrom,
} from "../src/types/StructLayout.ts";

const r: [number, number] = [4, 8];
const layouts: StructLayouts = new Map([
  ["Node", [
    { name: "next", type: "struct Node *", offset: 0, size: 8 },
    { name: "pair", type: "struct Pair", offset: 8, size: 8 },
  ]],
  ["Pair", [
    { name: "x", type: "int", offset: 0, size: 4 },
    { name: "y", type: "int", offset: 4, size: 4 },
  ]],
]);
const p = new VarRefExpr(r, "p");
function check(name: string, ok: boolean) {
  if (!ok) throw Error(name);
  console.log("PASS " + name);
}

function access(
  pointeeBits: number,
  bits: number,
  offset: ExprNode,
  store = false,
) {
  const pointer = TypeInfo.pointer(TypeInfo.integer(pointeeBits, false));
  const base = new VarRefExpr(r, "x8", pointer);
  const load = new MemExpr(
    r,
    new BinaryExpr(r, BinaryOperator.Add, base, offset),
    TypeInfo.integer(bits, false),
  );
  if (store) {
    const assignment = new AssignmentNode(r, load, new ConstExpr(r, 0));
    rewriteTypedMemoryAccess(new BlockNode(r, [assignment]), layouts);
    return assignment.target;
  }
  const ret = new ReturnNode(r, load);
  rewriteTypedMemoryAccess(new BlockNode(r, [ret]), layouts);
  return ret.expr;
}

{
  const args = Object.freeze(["a0"]);
  const pointer = new VarRefExpr(r, "items", typeInfoFromCType("int *"));
  const value = new MemExpr(
    r,
    new BinaryExpr(r, BinaryOperator.Add, pointer, new ConstExpr(r, 4)),
    TypeInfo.integer(32),
  );
  const call = new CallExpr(r, "consume", [value]);
  call.argumentStorage = args;
  rewriteTypedMemoryAccess(
    new BlockNode(r, [new ReturnNode(r, call)]),
    layouts,
  );
  check(
    "rewrite call arguments without writing frozen ABI facts",
    call.args[0] instanceof ArrayAccessExpr && call.argumentStorage === args,
  );
}
{
  const temp = new VarRefExpr(r, "stride");
  const index = new VarRefExpr(r, "i");
  const base = new VarRefExpr(r, "items", typeInfoFromCType("int *"));
  const load = () =>
    new MemExpr(
      r,
      new BinaryExpr(r, BinaryOperator.Add, base, temp),
      TypeInfo.integer(32),
    );
  const inside = new ReturnNode(r, load());
  const outside = new ReturnNode(r, load());
  const body = new BlockNode(r, [
    new AssignmentNode(
      r,
      temp,
      new BinaryExpr(r, BinaryOperator.Mul, index, new ConstExpr(r, 4)),
    ),
    new IfNode(r, new VarRefExpr(r, "test"), new BlockNode(r, [inside])),
    outside,
  ]);
  rewriteTypedMemoryAccess(body, layouts);
  check(
    "an enclosing statement list does not reprocess a nested index",
    inside.expr instanceof MemExpr && outside.expr instanceof ArrayAccessExpr,
  );
}
{
  const fields = structLayoutsFrom([{
    name: "S",
    fields: [
      { name: "invalid", type: "int", offset: "?", size: 4 },
      { name: "first", type: "int", offset: "0", size: "4" },
    ],
  }]);
  check(
    "a malformed displacement cannot claim the first field",
    structAccess(p, "S", 0, fields, true, 4)?.toString() === "p->first",
  );
}

const at40 = new ConstExpr(r, 40);
function pointerElement(offset: number, bits = 64) {
  const base = new VarRefExpr(r, "args", typeInfoFromCType("char **"));
  const address = offset
    ? new BinaryExpr(r, BinaryOperator.Add, base, new ConstExpr(r, offset))
    : base;
  const ret = new ReturnNode(
    r,
    new MemExpr(r, address, TypeInfo.integer(bits)),
  );
  rewriteTypedMemoryAccess(new BlockNode(r, [ret]), layouts);
  return ret.expr;
}
check(
  "pointer vectors include index zero",
  pointerElement(0)?.toString() === "args[0]",
);
check(
  "pointer vectors use pointer stride",
  pointerElement(16)?.toString() === "args[2]",
);
check(
  "partial pointer loads stay raw",
  pointerElement(8, 32) instanceof MemExpr,
);
check("unaligned pointer loads stay raw", pointerElement(1) instanceof MemExpr);
check(
  "a pointer load through a byte pointer retains its width",
  access(8, 64, at40) instanceof MemExpr,
);
check(
  "a narrow store through a word pointer stays narrow",
  access(64, 32, at40, true) instanceof MemExpr,
);
check(
  "a matching load becomes a subscript",
  access(64, 64, at40)?.toString() === "x8[5]",
);
const scaled = new BinaryExpr(
  r,
  BinaryOperator.Mul,
  new VarRefExpr(r, "i"),
  new ConstExpr(r, 4),
);
check(
  "scaled subscripts still require matching widths",
  access(32, 64, scaled) instanceof MemExpr,
);
check(
  "matching scaled access",
  access(32, 32, scaled) instanceof ArrayAccessExpr,
);
const next = structAccess(p, "Node", 0, layouts, true, 8);
check(
  "a recursive pointer field is a typed leaf",
  next?.toString() === "p->next" && next.typeInfo?.isPointer === true &&
    next.typeInfo.size === 64,
);
check(
  "nested member widths are checked at the leaf",
  structAccess(p, "Node", 12, layouts, true, 4)?.toString() === "p->pair.y",
);
check(
  "a combined load cannot alias one field",
  !structAccess(p, "Node", 8, layouts, true, 8),
);

function render(generator: CCodeGenerator, storage: string, value: ExprNode) {
  const fn = new FunctionNode(
    r,
    "read_value",
    {
      name: "read_value",
      returnType: TypeInfo.integer(32),
      parameters: [],
    },
    new BlockNode(r, [
      new VariableDeclNode(r, "x8", typeInfoFromCType(storage)!),
      new ReturnNode(r, value),
    ]),
  );
  return generator.generateFunction(fn);
}

const subscript = new ArrayAccessExpr(
  r,
  new VarRefExpr(r, "x8", typeInfoFromCType("uint8_t *")),
  new ConstExpr(r, 56),
);
const member = new MemberAccessExpr(
  r,
  new VarRefExpr(r, "x8", typeInfoFromCType("struct Pair *")),
  "y",
  undefined,
  true,
);
for (const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  const cpp = generator instanceof CPlusPlusCodeGenerator;
  check(
    "subscripts require pointers even in compact output",
    render(generator, "uintptr_t", subscript).includes(
      cpp ? "(reinterpret_cast<uint8_t *>(x8))[56]" : "((uint8_t *)x8)[56]",
    ),
  );
  check(
    "field access requires a pointer",
    render(generator, "uintptr_t", member).includes(
      cpp
        ? "(reinterpret_cast<struct Pair *>(x8))->y"
        : "((struct Pair *)x8)->y",
    ),
  );
  for (const storage of ["uint8_t *", "uint8_t[64]"]) {
    check(
      "preserve " + storage,
      render(generator, storage, subscript).includes("return x8[56];"),
    );
  }
}

const ptr = typeInfoFromCType("void *")!;
function consume(arg: ExprNode) {
  const call = new CallExpr(r, "consume", [arg], TypeInfo.integer(32));
  call.parameterTypes = [ptr];
  return call;
}
const address = new VarRefExpr(r, "x8", ptr);
const raw = new MemExpr(r, address, TypeInfo.integer(64, false));
GlobalConfig.set("casts", true);
const c = new CCodeGenerator();
const cpp = new CPlusPlusCodeGenerator();
check(
  "convert the loaded integer, preserving the width of the read",
  render(c, "uintptr_t", consume(raw)).includes(
    "consume((void *)(uintptr_t)((uint64_t *)x8)[0])",
  ),
);
check(
  "use the declared storage for pointer arguments",
  render(c, "uintptr_t", consume(address)).includes(
    "consume((void *)(uintptr_t)x8)",
  ),
);
check(
  "a pointer argument needs no conversion",
  render(c, "uint64_t *", consume(address)).includes("consume(x8)"),
);
GlobalConfig.set("casts", false);
check(
  "C++ requires explicit integer-to-pointer conversion",
  render(cpp, "uintptr_t", consume(raw)).includes(
    "consume(reinterpret_cast<void *>(reinterpret_cast<uint64_t *>(x8)[0]))",
  ),
);
check(
  "preserve actual pointers in C++",
  render(cpp, "uint64_t *", consume(address)).includes("consume(x8)"),
);

for (const barrier of ["index", "call", "branch", "none"]) {
  const index = new VarRefExpr(r, "i");
  const stride = new VarRefExpr(r, "stride");
  const update = new AssignmentNode(r, index, new ConstExpr(r, 7));
  const ret = new ReturnNode(
    r,
    new MemExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, "items", typeInfoFromCType("int *")),
        stride,
      ),
      TypeInfo.integer(32),
    ),
  );
  rewriteTypedMemoryAccess(
    new BlockNode(r, [
      new AssignmentNode(
        r,
        stride,
        new BinaryExpr(r, BinaryOperator.Mul, index, new ConstExpr(r, 4)),
      ),
      ...(barrier === "index"
        ? [update]
        : barrier === "call"
        ? [new AssignmentNode(r, index, new CallExpr(r, "next", []))]
        : barrier === "branch"
        ? [new IfNode(r, index, new BlockNode(r, [update]))]
        : []),
      ret,
    ]),
    layouts,
  );
  check(
    "scaled index stays valid only until a clobber " + barrier,
    (ret.expr instanceof ArrayAccessExpr) === (barrier === "none"),
  );
}

{
  const pointer = TypeInfo.pointer(TypeInfo.integer(32, false), 64);
  const items = new VarRefExpr(r, "items", pointer);
  const sub = (n: number) =>
    new BinaryExpr(r, BinaryOperator.Sub, items, new ConstExpr(r, n));
  function read(expr: ExprNode, bits = 32) {
    const load = new MemExpr(r, expr, TypeInfo.integer(32, false));
    load.integer = integerSemantics(bits);
    const ret = new ReturnNode(r, load);
    rewriteTypedMemoryAccess(new BlockNode(r, [ret]), layouts);
    return ret.expr!;
  }
  check("matching first element", read(items).toString() === "items[0]");
  check(
    "subtraction preserves the negative displacement",
    read(sub(8)).toString() === "items[-2]",
  );
  check(
    "unaligned displacement stays in bytes",
    read(sub(3)) instanceof MemExpr,
  );
  const narrow = read(sub(4), 8);
  check(
    "a wider inferred type cannot change the instruction width",
    narrow instanceof MemExpr &&
      new CCodeGenerator().generateExpression(narrow, 0).includes(
        "uint8_t *",
      ) &&
      new CPlusPlusCodeGenerator().generateExpression(narrow, 0).includes(
        "uint8_t *",
      ),
  );

  const word = new CastExpr(r, TypeInfo.integer(32, false), scaled);
  word.registerTruncation = true;
  word.integer = integerSemantics(32);
  const narrowed = access(32, 32, word);
  check(
    "narrowing the scaled byte offset keeps the modulo in typed accesses",
    narrowed instanceof ArrayAccessExpr &&
      narrowed.index instanceof BinaryExpr &&
      narrowed.index.op === BinaryOperator.And &&
      (narrowed.index.right as ConstExpr).value === 0x3fffffff,
  );
  word.integer = integerSemantics(32, true);
  check(
    "a signed product cannot use an unsigned mask",
    access(32, 32, word) instanceof MemExpr,
  );
  const index = new VarRefExpr(r, "pos", TypeInfo.integer(64, false));
  index.integer = integerSemantics(32, true);
  const stride = new BinaryExpr(
    r,
    BinaryOperator.Mul,
    new ConstExpr(r, 16),
    index,
  );
  const nodes = new VarRefExpr(
    r,
    "nodes",
    TypeInfo.pointer(new TypeInfo("Node", 128), 64),
  );
  const address = new BinaryExpr(
    r,
    BinaryOperator.Add,
    new BinaryExpr(r, BinaryOperator.Add, stride, nodes),
    new ConstExpr(r, 12),
  );
  const field = read(address);
  const gen = new CCodeGenerator();
  gen.casts = false;
  check(
    "record subscript keeps the signed index and verified field width",
    field instanceof MemberAccessExpr &&
      gen.generateExpression(field, 0).includes("nodes[(int32_t)pos].pair.y"),
  );
  check(
    "partial field reads stay byte-addressed",
    read(address, 16) instanceof MemExpr,
  );
}
