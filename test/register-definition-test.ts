import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { visitEntryReads } from "../src/analysis/EntryRegisters.ts";
import { flagInput } from "../src/analysis/ConditionRecovery.ts";
import {
  inputsChanged,
  registerDefinitionBefore,
  registerWriteBefore,
  registerWriteIndex,
} from "../src/analysis/RegisterInputs.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: [{ name: "wide", size: 64, offset: 0 }, {
    name: "byte",
    size: 8,
    offset: 8,
  }, { name: "top", size: 64, offset: 64 }],
  alias_info: [{ role_str: "PC", reg: "cursor" }, {
    role_str: "SP",
    reg: "top",
  }],
});
const write = (reg: string, value: number) =>
  new AssignExpression(
    new RegisterExpression(new IRRegister(reg, arch.registerBitWidth(reg))),
    new ConstantExpression(new IRConstant(value, 64)),
  );
const first = new IRInstruction(4, 8, IROpcode.Assign, [], write("wide", 42));
const second = new IRInstruction(8, 12, IROpcode.Assign, [], write("byte", 0));
const use = new IRInstruction(12, 16, IROpcode.Ret);
const scan = (options?: Parameters<typeof registerDefinitionBefore>[4]) =>
  registerDefinitionBefore([first, second, use], 2, "wide", arch, options);
if (scan() !== null) {
  throw Error("partial writes must block the earlier constant");
}
if (
  flagInput(
    [first, second, use],
    2,
    new IRRegister("wide", 64),
    undefined,
    arch,
  )
) throw Error("shifted byte invalidates the wide flag input");
second.expr = write("top", 7);
if (scan()?.idx !== 0 || scan({ stopAtStackWrite: true }) !== null) {
  throw Error("a changed stack pointer invalidates address copies");
}
const update = new ConditionalEffectExpression(write("wide", 1).src, [
  second.expr,
]);
second.expr = update;
if (scan()?.idx !== 0 || scan({ stopAtStackWrite: true }) !== null) {
  throw Error("a guarded write should block only dependent reads");
}
update.whenFalse.push(write("byte", 9));
if (scan() !== null) throw Error("overlap in the other arm must block replay");
update.whenFalse[0] = write("cursor", 0);
if (scan() !== null) throw Error("implicit control transfer crossed");
second.expr = update.whenTrue[0];
second.exprs = [write("wide", 2), write("wide", 3), second.expr];
if (scan()?.src !== (second.exprs[1] as AssignExpression).src) {
  throw Error("use the final matching effect");
}
second.exprs = undefined;
second.expr = undefined;
second.opcode = IROpcode.CJmp;
if (scan() !== null || scan({ fallthrough: true })?.idx !== 0) {
  throw Error("conditional fallthrough must be explicit");
}
const guard = new ConditionalEffectExpression(write("wide", 0).src, [
  write("cursor", 100),
]);
second.fail = 20;
if (scan({ fallthrough: true }) !== null) {
  throw Error("layout cannot contradict the CFG");
}
second.fail = 12;
second.expr = guard;
if (scan() !== null || scan({ fallthrough: true })?.idx !== 0) {
  throw Error("lifted PC guard blocked fallthrough");
}
second.unlifted = ["unsupported"];
if (scan({ fallthrough: true }) !== null) {
  throw Error("partial lift crossed a guard");
}
second.unlifted = undefined;
guard.whenTrue.push(write("wide", 0));
if (scan({ fallthrough: true }) !== null) {
  throw Error("extra data effect hidden by PC write");
}
guard.whenTrue.pop();
guard.whenFalse.push(write("byte", 9));
if (scan({ fallthrough: true }) !== null) {
  throw Error("guarded data write leaked an earlier value");
}
second.expr = undefined;
second.endAddr = 10;
if (scan({ fallthrough: true }) !== null) {
  throw Error("fallthrough cannot skip a gap");
}
second.opcode = IROpcode.Call;
second.callStorage = { argumentRegisters: [], preservedRegisters: ["wide"] };
if (scan() !== null || scan({ preserved: true })?.idx !== 0) {
  throw Error("only verified preserved reads may cross a call");
}
if (registerDefinitionBefore([use], 0, "wide", arch) !== undefined) {
  throw Error("entry is distinct from a blocked definition");
}
console.log(
  "PASS register definitions obey aliases, effect order and boundaries",
);

const select = new IRInstruction(8, 12, IROpcode.Cmov, [
  new IRRegister("wide", 64),
  new IRConstant(7, 64),
]);
const input = [first, select, use];
const conditional = registerWriteBefore(input, 2, "wide", arch);
if (
  conditional?.idx !== 1 || conditional.src ||
  registerDefinitionBefore(input, 2, "wide", arch) !== null
) throw Error("select requires conditional recovery");
select.operands[0] = new IRRegister("byte", 8);
if (registerWriteBefore(input, 2, "wide", arch) !== null) {
  throw Error("partial select hides older definition");
}
if (
  registerDefinitionBefore([first, use], 1, "wide", arch, {
    blocks: new Map([[4, 1], [12, 2]]),
  }) !== null
) throw Error("definition crossed a block boundary");

const arm = ArchModel.fromRegisterProfile({
  reg_info: [
    { name: "x0", size: 64, offset: 0 },
    { name: "w0", size: 32, offset: 0 },
    { name: "upper", size: 32, offset: 32 },
  ],
});
for (
  const keys of [["x0"], ["w0"], ["upper"], ["upper", "w0", "x0"], ["x0", "w0"]]
) {
  const map = new Map(keys.map((k) => [k, k]));
  for (const name of ["x0", "w0", "upper"]) {
    const expected = keys.find((k) => arm.sameRegister(k, name));
    if (arm.registerValue(map, name) !== expected) {
      throw Error("alias order " + keys + " for " + name);
    }
  }
}
const script = new Map<string, number | null>([["x0", null], ["w0", 0]]);
if (
  arm.registerValue(script, "x0") !== 0 ||
  arch.registerValue(new Map([["eax", 1]]), "rax") !== 1
) throw Error("noncanonical register maps");

// Compare both query orders and policy boundaries with the uncached scan.
const stream = Array.from(
  { length: 96 },
  (_, i) => new IRInstruction(i, i + 1, IROpcode.Nop),
);
stream[0].expr = write("wide", 11);
stream[40].expr = write("byte", 0);
stream[41].expr = write("wide", 22);
stream[64] = new IRInstruction(64, 65, IROpcode.Call);
stream[64].callStorage = {
  argumentRegisters: [],
  preservedRegisters: ["wide"],
};
stream[86].unlifted = ["unknown"];
const duplicate = new IRInstruction(0, 1, IROpcode.Nop);
const producer = registerWriteIndex(stream, arch);
if (
  producer.call("wide", 85) !== 64 || producer.read("wide", 85) !== null ||
  producer.definition("wide", 85) !== null ||
  producer.call("wide", 90) !== -1
) throw Error("cached calls must remain barriers to assignment queries");
const operandOnly = new IRInstruction(1, 2, IROpcode.Add, [
  new IRRegister("wide", 64),
]);
if (
  registerWriteIndex([stream[64], operandOnly, use], arch).call("wide", 2) !==
    -1
) throw Error("operand-only arithmetic masks the call");
const positions = registerWriteIndex([stream[0], duplicate, stream[0]], arch);
if (
  positions.position(0) !== 0 || positions.position(duplicate) !== 1 ||
  positions.position(stream[0]) !== 0 || positions.position(1) !== -1
) {
  throw Error("instruction and address lookups must preserve first matches");
}
const blocks = new Map(stream.map((i) => [i.addr, i.addr < 63 ? 1 : 2]));
for (const policy of [{}, { blocks }, { preserved: true }]) {
  const reader = registerWriteIndex(stream, arch, policy);
  for (
    const before of [
      25,
      31,
      20,
      40,
      41,
      42,
      62,
      63,
      64,
      65,
      84,
      87,
      0,
      45,
      95,
      33,
    ]
  ) {
    for (const name of ["wide", "byte", "top"]) {
      const expected = registerDefinitionBefore(
        stream,
        before,
        name,
        arch,
        policy,
      );
      const actual = reader.definition(name, before);
      if (
        expected
          ? expected.idx !== actual?.idx || expected.src !== actual?.src
          : actual !== expected
      ) throw Error("indexed definition mismatch " + name + " " + before);
    }
  }
}
let visits = 0;
const counted = new Proxy(stream, {
  get(t, k) {
    if (typeof k === "string" && /^\d+$/.test(k)) visits++;
    return Reflect.get(t, k);
  },
});
const reader = registerWriteIndex(counted, arch);
reader.read("wide", 30);
visits = 0;
reader.read("wide", 31);
reader.read("wide", 20);
if (visits > 2) throw Error("distant prefix scanned again");
const previous = stream[10];
reader.position(previous);
stream[10] = new IRInstruction(
  1000,
  1001,
  IROpcode.Assign,
  [],
  write("wide", 99),
);
reader.invalidate();
if (
  reader.position(previous) !== -1 || reader.position(1000) !== 10 ||
  reader.read("wide", 30)?.src !== (stream[10].expr as AssignExpression).src
) {
  throw Error("in-place replacement retained stale positions or values");
}
const raw = new IRInstruction(8, 12, IROpcode.Assign, [
  new IRRegister("byte", 8),
  new IRConstant(7, 8),
]);
if (
  registerDefinitionBefore([raw, use], 1, "wide", arch) !== null ||
  registerDefinitionBefore([first, raw, use], 2, "wide", arch) !== null
) throw Error("operand-only alias must hide entry and earlier values");

const decoded = new DisassemblyParser(arch).parseOp({
  addr: 8,
  size: 4,
  disasm: "mov top, 7",
  regs_read: ["cursor"],
  regs_write: ["byte", "top"],
});
decoded.expr = write("top", 7);
const seq = [first, decoded, use];
if (
  decoded.registerReads?.[0] !== "cursor" ||
  registerDefinitionBefore(seq, 2, "wide", arch) !== null ||
  !inputsChanged(seq, arch, 1, 2, ["wide"]) ||
  registerDefinitionBefore(seq, 2, "top", arch)?.idx !== 1
) {
  throw Error("implicit partial write invalidates just the overlapping input");
}
const fn = new IRFunction("input", 8);
fn.createBlock(8).instructions.push(decoded, use);
const entries = visitEntryReads(fn, arch, ["wide", "cursor"]).get(use.addr);
if (!entries?.has("cursor") || entries.has("wide")) {
  throw Error("entry aliases survived a decoder-only write");
}
