import { CallSiteAnalyzer } from "../src/analysis/CallSiteAnalyzer.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { testClient } from "./harness/client.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
const bank = ["r0", "r1", "r2", "r3"];
const arch = ArchModel.fromRegisterProfile({
  alias_info: [...bank.map((reg, i) => ({ role_str: "A" + i, reg })), {
    role_str: "PC",
    reg: "pc",
  }, { role_str: "SP", reg: "sp" }],
  reg_info: [...bank, "r4", "pc", "sp", "cpsr"].map((name, i) => ({
    name,
    size: 32,
    offset: i * 32,
  })),
}).forTarget("arm");
const gen = new CCodeGenerator();
for (
  const mode of [
    "little",
    "big",
    "unknown order",
    "gap",
    "fixed",
    "clobber",
    "partial",
    "other prologue",
    "positional",
    "wrong pair",
    "missing spill",
    "stale spill",
    "conditional",
  ]
) {
  const r2 = testClient({
    getByteOrder: () =>
      mode === "big" ? "big" : mode === "unknown order" ? undefined : "little",
    getCallableSignature: () =>
      mode === "fixed"
        ? { args: [{ type: "int" }], reflowExactSignature: true }
        : null,
    getOpsAt: () => [{
      addr: 100,
      size: 4,
      type: "push",
      opex: {
        operands: (mode === "other prologue" ? ["r4", "lr"] : bank).map(
          (value) => ({ type: "reg", value }),
        ),
      },
    }],
  });
  const register = (name: string) => new IRRegister(name, 32);
  const read = (name: string) => new RegisterExpression(register(name));
  const memory = (base: string, off: number, width = 32) =>
    new MemoryExpression(
      new IRMemoryRef(register(base), off, undefined, 1, width),
    );
  const literal = new IRConstant(0x1000, 32);
  literal.resolvedString = mode === "positional" ? "%1$lld %s" : "%lld %s";
  const pair = new IRInstruction(8, 12, IROpcode.Assign, [
    register("r2"),
    register(mode === "wrong pair" ? "r4" : "r3"),
  ]);
  pair.mnemonic = "ldrd";
  if (mode === "conditional") pair.condCode = "eq";
  pair.exprs = [
    new AssignExpression(read("r2"), memory("r4", 0)),
    new AssignExpression(read("r3"), memory("r4", 4)),
  ];
  pair.expr = pair.exprs[1];
  const call = new IRInstruction(20, 24, IROpcode.Call);
  call.callTarget = "output";
  call.jump = call.callTargetAddr = 100;
  const insts = [
    new IRInstruction(
      4,
      8,
      IROpcode.Assign,
      [],
      new AssignExpression(read("r1"), read("r4")),
    ),
    pair,
    new IRInstruction(
      12,
      16,
      IROpcode.Assign,
      [],
      new AssignExpression(read("r0"), new ConstantExpression(literal)),
    ),
    new IRInstruction(
      16,
      20,
      IROpcode.Assign,
      [],
      new AssignExpression(
        mode === "clobber" ? read("r2") : memory(
          "sp",
          mode === "missing spill" ? 4 : 0,
          mode === "partial" ? 16 : 32,
        ),
        read("r1"),
      ),
    ),
    call,
  ];
  if (mode === "stale spill") {
    insts[3].endAddr = 18;
    insts.splice(
      4,
      0,
      new IRInstruction(
        18,
        20,
        IROpcode.Assign,
        [],
        new AssignExpression(read("r1"), read("r4")),
      ),
    );
  }
  const localVarMap = new StackSlotNameMap(arch);
  const recovery = new CallArgRecovery(r2, arch);
  const result = new CallSiteAnalyzer({
    r2,
    currentInsts: insts,
    sourceLanguage: "c",
    localVarMap,
    instructionBlocks: new Map(
      insts.map((i) => [i.addr, mode === "gap" && i === pair ? 0 : 1]),
    ),
    callArgRecovery: recovery,
    exprMapper: new ExprMapper({
      r2,
      arch,
      currentInsts: insts,
      localVarMap,
      getArgRegisters: () => bank,
    }),
  }).analyze().get(20)!;
  const text = gen.generateExpression(result.returnValue!, 0);
  const valid = mode === "little" || mode === "big";
  const [low, high] = mode === "big" ? ["r3", "r2"] : ["r2", "r3"];
  if (
    valid
      ? result.args.length !== 3 ||
        !text.includes("(uint64_t)" + high + " << 32") ||
        !text.includes("(uint32_t)" + low) || !text.includes("(long long)") ||
        !result.consumedAddrs?.includes(16) ||
        result.args[2].toString() !== "r1"
      : text.includes("(long long)") || result.consumedAddrs?.includes(16)
  ) {
    throw Error(mode + " " + text);
  }
  console.log("PASS ARM doubleword format " + mode);
}
