import {
  ArrayAccessExpr,
  type AstNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  MemberAccessExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator as Op, TypeKind } from "../src/ir/IRTypes.ts";
import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { recoverSwiftCollections } from "../src/semantics/SwiftCollections.ts";
import { foldSwiftByteEquality } from "../src/semantics/SwiftCollectionFlow.ts";

const r: [number, number] = [0x1000, 0x1020];
const generator = new SwiftCodeGenerator();
const constant = (n: number) => new ConstExpr(r, n);
const type = new TypeInfo("[UInt8]", 64, false, true);
const array = new VarRefExpr(r, "data", type);

function compare(length: number, second: number, source = array, mismatch = 0) {
  function guard(value: ExprNode, n: number) {
    return new IfNode(
      r,
      new BinaryExpr(r, Op.Ne, value, constant(n)),
      new BlockNode(r, [new ReturnNode(r, constant(mismatch))]),
    );
  }
  const body: AstNode[] = [
    guard(new MemberAccessExpr(r, array, "count"), length),
    guard(new ArrayAccessExpr(r, array, constant(0)), 13),
    new ReturnNode(
      r,
      new BinaryExpr(
        r,
        Op.Eq,
        new ArrayAccessExpr(r, source, constant(second)),
        constant(10),
      ),
    ),
  ];
  foldSwiftByteEquality(body);
  return generator.generateBlock(new BlockNode(r, body), 0).trim();
}
if (compare(2, 1) !== "return (data == [13, 10])") {
  throw Error("complete byte comparison");
}
for (
  const body of [
    compare(3, 1),
    compare(2, 0),
    compare(2, 2),
    compare(2, 1, new VarRefExpr(r, "other", type)),
    compare(2, 1, array, 1),
  ]
) {
  if (!body.includes("data.count")) {
    throw Error("folded a partial or inverted comparison");
  }
}

// A small String predicate, different from the integration fixture. A
// clobbered second word, an opaque call, or an extra store must leave the
// existing AST (including any diagnostic evidence) intact.
function recover(
  change?:
    | "half"
    | "call"
    | "store"
    | "unlifted"
    | "prototype"
    | "narrow"
    | "shift"
    | "stack",
) {
  const ir = new IRFunction("test", r[0]);
  const block = ir.createBlock(ir.addr);
  const x = (n: number) => new IRRegister("x" + n, 64);
  function add(
    op: IROpcode,
    mnemonic: string,
    ...args: (IRRegister | IRConstant | IRMemoryRef)[]
  ) {
    const at = block.endAddr;
    const i = new IRInstruction(
      at,
      at + 4,
      op,
      args,
      undefined,
      undefined,
      mnemonic,
    );
    block.addInstruction(i);
    return i;
  }
  if (change === "half") {
    add(IROpcode.Assign, "mov", x(1), new IRConstant(0, 64));
  }
  if (change === "narrow") {
    add(
      IROpcode.Assign,
      "mov",
      new IRRegister("w1", 32),
      new IRRegister("w1", 32),
    );
  }
  if (change === "stack") {
    const sp = new IRRegister("sp", 64);
    add(IROpcode.Assign, "sub", sp, sp, new IRConstant(16, 64));
  }
  const copy = add(IROpcode.Call, "bl");
  copy.callTarget = "Swift._copyCollectionToContiguousArray";
  copy.callTargetAddr = 0x2000;
  add(IROpcode.Assign, "ldr", x(9), new IRMemoryRef(x(0), 16));
  if (change === "call") {
    const call = add(IROpcode.Call, "bl");
    call.callTarget = "sideEffect";
    call.callTargetAddr = 0x3000;
  }
  if (change === "store") {
    add(IROpcode.Assign, "str", x(9), new IRMemoryRef(x(0), 32));
  }
  const cmp = add(IROpcode.Cmp, "cmp", x(9), new IRConstant(0, 64));
  if (change === "shift") {
    cmp.opex = {
      operands: [{ type: "reg", value: "x9" }, {
        type: "imm",
        value: 0,
        shift: { type: "lsl", value: 12 },
      }],
    };
  }
  if (change === "unlifted") cmp.unlifted = ["unknown"];
  add(IROpcode.Cmov, "cset", new IRRegister("w0", 32)).condCode = "eq";
  add(IROpcode.Ret, "ret");
  const host = {
    getFunctionSignature: () => ({
      reflowExactSignature: change === "prototype",
    }),
    getMangledName: (addr: number) =>
      addr === ir.addr
        ? "_$s4demo7isEmptyySbSSF"
        : addr === 0x2000
        ? "_$ss32_copyCollectionToContiguousArrayys0dE0Vy7ElementQzGxSlRzlFSS8UTF8ViewV_Tgq5"
        : undefined,
  } as unknown as Radare2Interface;
  const fn = new FunctionNode(r, ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    parameters: [],
    returnType: { name: "Bool" },
  }, new BlockNode(r, [new ReturnNode(r, constant(0))]));
  const before = generator.generateFunction(fn);
  const changed = recoverSwiftCollections(fn, ir, host);
  const after = generator.generateFunction(fn);
  if (change) {
    if (changed || after !== before) throw Error("unsafe recovery: " + change);
  } else if (
    !changed || !after.includes("func isEmpty(_ input: String)") ||
    !after.includes("return (bytes.count == 0)")
  ) throw Error(after);
}
recover();
for (
  const change of [
    "half",
    "call",
    "store",
    "unlifted",
    "prototype",
    "narrow",
    "shift",
    "stack",
  ] as const
) recover(change);
