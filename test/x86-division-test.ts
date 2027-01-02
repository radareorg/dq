import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { recoverX86Divisions } from "../src/semantics/X86Division.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["rax", "eax", "rdx", "edx", "rcx", "ecx", "rbx", "ebx"].map((
    name,
    i,
  ) => ({
    name,
    size: i % 2 ? 32 : 64,
    offset: Math.floor(i / 2) * 64,
    type_str: "gpr",
  })),
});
const parser = EsilParser.forArch(arch);
function lift(
  addr: number,
  mnemonic: string,
  esil: string,
  operands: IRRegister[] = [],
) {
  const effects = parser.parseAll(esil, addr);
  const inst = new IRInstruction(
    addr,
    addr + 1,
    IROpcode.Invalid,
    operands,
    effects.at(-1),
    undefined,
    mnemonic,
  );
  inst.operandSource = "opex";
  inst.exprs = effects;
  return inst;
}
for (const bits of [32, 64]) {
  const lo = bits === 32 ? "eax" : "rax", hi = bits === 32 ? "edx" : "rdx";
  const fill = bits === 32 ? "0xffffffff" : "-1";
  for (
    const mode of [
      "direct",
      "independent",
      "missing",
      "gap",
      "partial",
      "clobber low",
      "clobber high",
      "read high",
      "wrong shift",
      "wrong sign",
      "wrong divisor",
      "divisor high",
      "divisor low",
      "unknown",
      "extra write",
    ]
  ) {
    const input = mode === "divisor high"
      ? hi
      : mode === "divisor low"
      ? lo
      : bits === 32
      ? "ecx"
      : "rcx";
    const sign = mode === "wrong sign" ? bits - 2 : bits - 1;
    const prep = lift(
      1,
      bits === 32 ? "cdq" : "cqo",
      `0,${hi},=,${sign},${lo},>>,?{,${fill},${hi},=,}`,
    );
    const insts = mode === "missing" ? [] : [prep];
    const extra: Record<string, string> = {
      independent: "32,ecx,~,rcx,=",
      "clobber low": "3,eax,=",
      "clobber high": "3,edx,=",
      "read high": "edx,ecx,=",
    };
    if (extra[mode]) {
      insts.push(
        lift(2, mode === "independent" ? "movsxd" : "mov", extra[mode]),
      );
    }
    const shift = mode === "wrong shift" ? bits - 1 : bits;
    const pair = `${bits},${input},~,${shift},${hi},<<,${lo},+`;
    const div = lift(
      extra[mode] || mode === "gap" ? 3 : 2,
      "idiv",
      `${pair},~%,${pair},~/,${lo},=,${hi},=`,
      [
        new IRRegister(
          mode === "wrong divisor" ? bits === 32 ? "ebx" : "rbx" : input,
          bits,
        ),
      ],
    );
    insts.push(div);
    if (mode === "unknown") div.unlifted = ["unknown"];
    if (mode === "partial") div.exprs!.pop();
    if (mode === "extra write") div.exprs!.push(prep.exprs![0]);
    const before = JSON.stringify(insts);
    recoverX86Divisions(insts, arch);
    if (mode === "direct" || mode === "independent") {
      const [capture, quotient, restore] = div.exprs!;
      if (
        !(capture instanceof AssignExpression &&
          capture.dst instanceof RegisterExpression &&
          capture.dst.register.temporary &&
          restore instanceof AssignExpression &&
          restore.src.toString() === capture.dst.toString() &&
          restore.dst.toString() === hi &&
          quotient instanceof AssignExpression &&
          quotient.dst.toString() === lo &&
          prep.exprs?.length === 1 && prep.expr?.toString().includes("asr"))
      ) throw Error("result order " + before);
      for (
        const [op, e] of [["~%", capture.src], ["~/", quotient.src]] as const
      ) {
        if (
          !(e instanceof BinaryOpExpression && e.op === op &&
            e.integer?.bits === bits &&
            e.integer.signed && e.left.toString() === lo &&
            e.right.toString() === input)
        ) throw Error(e.toString());
      }
    } else if (JSON.stringify(insts) !== before) throw Error("changed " + mode);
    console.log("PASS IDIV", bits, mode);
  }
}

const decoder = new DisassemblyParser(arch);
for (
  const [disasm, low, high] of [
    ["cwd", "ax", "dx"],
    ["cdq", "eax", "edx"],
    ["cqo", "rax", "rdx"],
  ]
) {
  const pair = [low, high];
  const op = decoder.parseOp({
    addr: 0,
    size: 2,
    disasm,
    regs_read: [low],
    regs_write: pair,
  });
  if (
    op.registerReads?.[0] !== low || op.registerWrites?.join() !== high ||
    pair.length !== 2
  ) {
    throw Error(disasm + " must preserve the low word");
  }
  const div = decoder.parseOp({
    addr: 2,
    size: 2,
    disasm: "idiv ecx",
    regs_read: pair,
    regs_write: pair,
  });
  if (div.registerWrites?.length !== 2) {
    throw Error("division replaces both halves");
  }
}
