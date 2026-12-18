import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
import { recoverArm64ObjectiveC } from "../src/semantics/Arm64ObjectiveC.ts";

function check(ok: unknown, what: string) {
  if (!ok) throw new Error(what);
}
const reg = (name: string) => new IRRegister(name, 64);
const imm = (n: number) => new IRConstant(n, 64);
const assign = (
  name: string,
  dst: string,
  src: IRRegister | IRMemoryRef | IRConstant,
) =>
  new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [reg(dst), src],
    undefined,
    undefined,
    name,
  );
const selector = "blend:scale:with:weight:";
const stub = "sym.objc_msgSend$" + selector;
const mixed = "d44@0:8q16d24@32f40";
function recover(
  target: string,
  encoding: string | null,
  setup: IRInstruction[],
  tail = false,
  exact = false,
) {
  const fn = new IRFunction("test", 0);
  const call = new IRInstruction(80, 84, tail ? IROpcode.Jmp : IROpcode.Call);
  call.mnemonic = tail ? "b" : "bl";
  call.jump = 0x800;
  if (!tail) call.callTarget = target;
  const block = fn.createBlock(0);
  block.instructions.push(...setup, call);
  if (!tail) block.instructions.push(new IRInstruction(84, 88, IROpcode.Ret));
  recoverArm64ObjectiveC(fn, {
    getNameAt: (addr) => addr === 0x800 ? target : null,
    getObjCMethodEncoding: () => encoding,
    getObjCSelectorAt: (addr) => addr === 0x4020 ? selector : undefined,
  }, exact);
  return { call, fn };
}
const floats = [
  assign("fmov", "d0", imm(2.5)),
  assign("fmov", "s1", imm(1.25)),
];
const { fn, call } = recover(stub, mixed, floats);
check(
  call.callStorage?.argumentRegisters.join(",") === "x0,x2,d0,x3,s1" &&
    call.objcDispatch?.floatConstants.get("s1") === 1.25 &&
    !call.objcDispatch.unresolved &&
    fn.args[0]?.ref === "x0" && fn.returnType?.name === "double" &&
    call.callStorage.returnRegister === "d0",
  "typed stub",
);
const classic = [
  assign("adrp", "x8", imm(0x4000)),
  assign("ldr", "x1", new IRMemoryRef(reg("x8"), 32)),
  ...floats,
];
check(
  recover("objc_msgSend", mixed, classic).call.callStorage?.argumentRegisters
    .join(",") === "x0,x1,x2,d0,x3,s1",
  "classic keeps selector register",
);
check(
  !recover("objc_msgSend", mixed, [...classic, assign("mov", "w1", imm(4))])
    .call.objcDispatch,
  "clobbered selector",
);
check(
  recover(stub, mixed, [], true).fn.args.map((a) => a.ref).join(",") ===
    "x0,d0,s1",
  "forwarded tail scalars",
);
check(
  !recover(stub, mixed, [], true, true).fn.args.length,
  "exact prototype wins",
);
check(
  recover(stub, null, floats).call.objcDispatch?.unresolved,
  "conflicting types",
);
check(
  recover(stub, mixed, [...floats, assign("fmov", "d1", imm(6))]).call
    .objcDispatch?.unresolved,
  "wrong lane width",
);
const prior = recover(stub, mixed, [
  ...floats,
  new IRInstruction(20, 24, IROpcode.Call),
]);
check(
  prior.call.objcDispatch?.unresolved && !prior.fn.args.length,
  "previous call kills scalar and receiver",
);
const clear = recover("objc_msgSend$clear", "v16@0:8", []);
check(
  !clear.call.callStorage?.returnRegister &&
    clear.fn.returnType?.name === "void",
  "void result",
);
