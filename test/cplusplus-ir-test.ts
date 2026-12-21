import { transferStackWord } from "../src/semantics/StackWord.ts";
// C++ facts must survive the r2 instruction -> IR -> callsite boundary.

import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { BlockNode, ReturnNode, TryNode } from "../src/ast/HighLevelAST.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { recoverCPlusPlusCatch } from "../src/semantics/CPlusPlusCatch.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const method = {
  addr: 0x2000,
  signature: "Rectangle::area(int) const",
  name: "area",
  qualifiedName: "Rectangle::area",
  owner: "Rectangle",
  parameterTypes: ["int"],
  flags: ["virtual", "const"],
  isConstructor: false,
  isDestructor: false,
  isConst: true,
  isStatic: false,
  isVirtual: true,
};
const r2: any = {
  getCPlusPlusFunctionAt: (addr: number) =>
    addr === 0x2000 ? method : undefined,
  getNameAt: (addr: number) =>
    addr === 0x2000 ? "sym.Rectangle.area" : undefined,
};
const builder = new IRBuilder(r2, "cpp") as any;

const current = new IRInstruction(0x1000, 0x1004, IROpcode.Call, []);
builder.attachCallTarget(current, { jump: 0x2000 });
assert(
  "current agfj jump targets retain exact C++ callees",
  current.callTargetAddr === 0x2000 &&
    current.callTarget === "Rectangle::area",
);

const legacy = new IRInstruction(0x1100, 0x1104, IROpcode.Call, []);
builder.attachCallTarget(legacy, {
  refs: [{ type: "CALL", addr: 0x2000 }],
});
assert(
  "older r2 CALL refs remain supported",
  legacy.callTargetAddr === 0x2000 && legacy.callTarget === "Rectangle::area",
);

const indirect = new IRInstruction(0x1200, 0x1204, IROpcode.Call, []);
builder.attachCallTarget(indirect, {});
assert(
  "indirect calls are not assigned a guessed direct target",
  indirect.callTargetAddr === undefined && indirect.callTarget === undefined,
);

// A landing pad after RET returns through the same epilogue as the try.
// Alter one fact at a time to ensure partial matches leave the input intact.
function wrapper(two = false) {
  const int = new TypeInfo("int", 32);
  const ir = new IRFunction("wrapper", 0x1000, int);
  ir.args = [{ name: "x", ref: "x0", type: int }];
  const sp = new IRRegister("sp", 64);
  const fp = new IRRegister("fp", 64);
  const lr = new IRRegister("lr", 64);
  const imm = (n: number) => new IRConstant(n, 64);
  let block = ir.createBlock(ir.addr);
  function emit(mnemonic: string, args: IROperand[], opcode = IROpcode.Assign) {
    const pc = block.endAddr;
    const op = new IRInstruction(
      pc,
      pc + 4,
      opcode,
      args,
      undefined,
      undefined,
      mnemonic,
    );
    block.addInstruction(op);
    return op;
  }
  function call(name: string, target: number) {
    const op = emit("bl", [imm(target)], IROpcode.Call);
    op.callTarget = name;
    op.callTargetAddr = target;
    return op;
  }
  emit("stp", [fp, lr, new IRMemoryRef(sp, -16)]).bytes = "fd7bbfa9";
  emit("mov", [fp, sp]);
  const risk = call("risk", 0x2000);
  const second = two ? call("step", 0x2010) : risk;
  const restore = emit("ldp", [fp, lr, new IRMemoryRef(sp), imm(16)]);
  restore.bytes = "fd7bc1a8";
  emit("ret", [], IROpcode.Ret);
  block = ir.createBlock(0x1020);
  const begin = call("__cxa_begin_catch", 0x2100);
  const end = call("__cxa_end_catch", 0x2200);
  emit("mov", [new IRRegister("w0", 32), imm(-1)]);
  const branch = emit("b", [imm(restore.addr)], IROpcode.Jmp);
  branch.jump = restore.addr;
  ir.exceptionHandlers.push({
    index: 0,
    from: risk.addr,
    to: second.endAddr,
    handler: begin.addr,
    filter: 0,
    kind: "catch",
    typeFilter: 1,
    catchAll: true,
  });
  return { ir, risk, second, restore, end, branch };
}

function recovers(
  change?: (input: ReturnType<typeof wrapper>) => void,
  two = false,
) {
  const input = wrapper(two);
  change?.(input);
  const original = new ReturnNode([0x1000, 0x1004]);
  const body = new BlockNode([0x1000, 0x1030], [original]);
  const matched = recoverCPlusPlusCatch(body, input.ir, () => ({
    ...method,
    name: "risk",
    qualifiedName: "risk",
    signature: "risk(int)",
    owner: undefined,
    isVirtual: false,
    isConst: false,
    flags: [],
  }));
  if (!matched && body.statements[0] !== original) {
    throw Error("partial catch rewrite");
  }
  return body.statements[0] instanceof TryNode;
}

assert("two calls under one handler", recovers(undefined, true));
for (const shared of [true, false]) {
  const ok = recovers(({ ir, second }) => {
    const first = ir.exceptionHandlers[0];
    ir.exceptionHandlers.push({
      ...first,
      index: 1,
      from: second.addr,
      handler: first.handler + (shared ? 0 : 4),
    });
    first.to = second.addr;
  }, true);
  assert("only identical adjacent landing pads can merge", ok === shared);
}
assert(
  "do not move a call inside a shorter try",
  !recovers(({ ir, risk }) => ir.exceptionHandlers[0].to = risk.endAddr, true),
);
assert("a shared epilogue allows one protected call", recovers());
assert(
  "no try without exception metadata",
  !recovers(({ ir }) => ir.exceptionHandlers = []),
);
assert(
  "a cleanup is not a catch",
  !recovers(({ ir }) => ir.exceptionHandlers[0].kind = "cleanup"),
);
assert(
  "the target operand must agree with the symbol",
  !recovers(({ risk }) => risk.callTargetAddr = 0x2010),
);
assert(
  "never discard an unrelated handler call",
  !recovers(({ end }) => end.callTarget = "log_error"),
);
assert(
  "the saved frame must match",
  !recovers(({ restore }) => restore.operands[3] = new IRConstant(32, 64)),
);
assert(
  "a cyclic handler does not return",
  !recovers(({ branch }) => {
    branch.jump = branch.addr;
    branch.operands[0] = new IRConstant(branch.addr, 64);
  }),
);

console.log("cplusplus-ir: all assertions passed");

import { recoverOutlinedExceptions } from "../src/semantics/CPlusPlus.ts";

for (const reg of ["x2", "x1"]) {
  const fn = new IRFunction("example", 16, new TypeInfo("void", 0));
  const call = new IRInstruction(16, 20, IROpcode.Call, []);
  call.callTarget = "sym._OUTLINED_FUNCTION_7";
  call.callTargetAddr = 32;
  fn.createBlock(16).addInstruction(call);
  recoverOutlinedExceptions(fn, {
    getOpsAt: () => [
      {
        addr: 32,
        size: 4,
        mnemonic: "mov",
        opex: {
          operands: [{ type: "reg", value: reg }, { type: "imm", value: 0 }],
        },
      },
      { addr: 36, size: 4, mnemonic: "b", type: "jmp", jump: 80 },
    ],
    getNameAt: () => "sym.imp.__cxa_throw",
  });
  assert(
    "only forward a helper preserving the type argument " + reg,
    reg === "x2"
      ? call.callTargetAddr === 80 && call.explicitCallArgs?.length === 3
      : call.callTargetAddr === 32 && !call.explicitCallArgs,
  );
}

{
  const state = new Map([["x0", 1], ["x1", 2]]);
  if (
    !transferStackWord(state, "x0", false, 0, 8, 8) ||
    !transferStackWord(state, "x1", false, 4, 4, 8) ||
    transferStackWord(state, "x2", true, 0, 8, 8) ||
    !transferStackWord(state, "x0", false, 0, 8, 8) ||
    transferStackWord(state, "x2", true, 4, 4, 8)
  ) throw Error("overlapping frame words");
}
