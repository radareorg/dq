import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import {
  ConditionalEffectExpression,
  instructionExprs,
  IRInstruction,
  IROpcode,
  SystemEffectExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");

const profile = {
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "R0", reg: "rax" }, {
    role_str: "SP",
    reg: "rsp",
  }],
  reg_info: [
    "pc",
    "rax",
    "rsp",
    "reg0",
    "reg1",
    "reg8",
    "reg9",
    "reg11",
    "msr1",
    "rom",
    "t10d",
    "t56d",
    "done",
    "ucf",
    "uzf",
    "cf",
    "zf",
    "pf",
    "sf",
    "of",
    "ezf",
  ].map((name, i) => ({
    name,
    size: i < 12 ? 64 : 1,
    offset: i * 64,
    type_str: "gpr",
  })),
};
function op(
  addr: number,
  type: string,
  opcode: string,
  esil: string,
  extra: Partial<InstructionInfo> = {},
): InstructionInfo {
  return {
    addr,
    type,
    opcode,
    esil,
    size: 8,
    opex: { modeled: true },
    ...extra,
  };
}
function rom(addr: number, target: number, guard?: string): InstructionInfo {
  const body = "0x" + target.toString(16) + ",rom,=,BREAK";
  return op(
    addr,
    guard ? "ucjmp" : "ujmp",
    guard ? "jnz.z" : "sw_rom",
    guard ? guard + ",?{," + body + ",}" : body,
    {
      size: guard ? 8 : 4,
      fail: guard ? addr + 8 : undefined,
      val: target,
      regs_write: ["rom"],
      opex: { modeled: true, external: true, microaddr: target },
    },
  );
}
function block(
  ops: InstructionInfo[],
  jump?: number,
  fail?: number,
): BasicBlockInfo {
  return {
    addr: ops[0].addr,
    ops,
    jump,
    fail,
    succs: [],
    size: ops.reduce((s, op) => s + op.size!, 0),
  };
}
// Trimmed agfj and aoj data from family 17 revision 08101004.
const fixture = [
  block(
    [op(0x7b8, "cjmp", "jz.z 0x7dc", "uzf,?{,0x7dc,pc,=,}", {
      val: 0x1fdf,
      cond: "eq",
    })],
    0x7dc,
    0x7c0,
  ),
  block(
    [
      op(
        0x7c0,
        "sub",
        "sub.ZCd reg0, reg11, 0x7",
        "0x7,reg11,-,DUP,reg11,0xffffffff,^,0x7,|,&,reg11,0xffffffff,^,0x7,&,|,31,SWAP,>>,1,&,ucf,:=,0xffffffff,&,DUP,!,uzf,:=,reg0,=",
      ),
      rom(0x7c8, 0xb8f, "ucf,!"),
    ],
    undefined,
    0x7d0,
  ),
  block([op(0x7d0, "nop", "nop", ","), rom(0x7d8, 0xaba)]),
  block(
    [
      op(
        0x7dc,
        "sub",
        "sub.Zd reg0, reg9, 0x2011",
        "0x2011,reg9,-,0xffffffff,&,DUP,!,uzf,:=,reg0,=",
      ),
      op(0x7e4, "cjmp", "jz.z 0xbf0", "uzf,?{,0xbf0,pc,=,}", { cond: "eq" }),
    ],
    0xbf0,
    0x7ec,
  ),
  block([
    op(0x7ec, "nop", "nop", ","),
    op(0x7f4, "nop", "nop", ","),
    rom(0x7fc, 0x7bf),
  ]),
  block(
    [
      op(0xbf0, "unk", "uop", "863,1,TRAP", {
        id: 863,
        opex: { modeled: false, raw: "0xb82fa08084278700" },
      }),
      rom(0xbf8, 0x7bf, "uzf,!"),
    ],
    undefined,
    0xc00,
  ),
  block([
    op(
      0xc00,
      "load",
      "ld.q reg8, msr1:[reg1+reg1+0x281]",
      "0x281,reg1,+,reg1,+,msr1,+,[8],reg8,=",
    ),
    op(0xc08, "unk", "unk_op.d", "712,1,TRAP", {
      id: 712,
      opex: { modeled: false, raw: "0x78640c14a0080610" },
    }),
    rom(0xc10, 0x92b),
  ]),
];
function build(blocks: BasicBlockInfo[], architecture = "amducode") {
  const addr = blocks[0].addr;
  const r2: any = {
    getArchitecture: () => architecture,
    getRegisterProfile: () => profile,
    getFunctions: () => [{
      addr,
      name: "patch",
      size: 0x500,
      attributes: functionAttributes("PK"),
    }],
    getFunctionCFG: () => ({ blocks: structuredClone(blocks) }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const fn = new IRBuilder(r2, "c").buildIRForFunctionAt(addr)!;
  const arch = ArchModel.fromRegisterProfile(profile);
  const instructions = new Map<number, IRInstruction>();
  for (const bb of fn.basicBlocks.values()) {
    for (const inst of bb.instructions) {
      instructions.set(inst.addr, inst);
    }
  }
  new ConstPropPass(arch).apply(fn);
  new DeadCodeElimPass(arch).apply(fn);
  const snapshots = new ReachingDefsPass(arch).analyze(fn);
  const ast = new Structurer(r2).structure(fn, snapshots);
  return {
    fn,
    instructions,
    code: new CCodeGenerator(false).generateFunction(ast),
  };
}
const { fn, instructions, code } = build(fixture);
if (
  fn.basicBlocks.size !== 7 || instructions.size !== 15 ||
  !fn.basicBlocks.get(0x7c0)?.successors.has(fn.basicBlocks.get(0x7d0)!)
) throw Error("bad local graph");
const unknown = [...instructions.values()].filter((i) =>
  i.expr instanceof UnknownEffectExpression
).map((i) => i.addr);
if (unknown.join() !== [0xbf0, 0xc08].join()) throw Error(code);
for (
  const [site, target, conditional] of [
    [0x7c8, 0xb8f, true],
    [0x7d8, 0xaba, false],
    [0x7fc, 0x7bf, false],
    [0xbf8, 0x7bf, true],
    [0xc10, 0x92b, false],
  ] as const
) {
  const inst = instructions.get(site)!;
  const transfer = inst.expr instanceof ConditionalEffectExpression
    ? inst.expr.whenTrue[0]
    : inst.expr;
  if (
    (inst.opcode === IROpcode.CJmp) !== conditional ||
    inst.jump !== undefined ||
    !(transfer instanceof SystemEffectExpression && transfer.terminates &&
      transfer.operation === "rom-jump" &&
      transfer.operands[0].toString() === String(target))
  ) throw Error(String(inst));
}
if (
  code.match(/__reflow_amducode_rom_jump/g)?.length !== 5 ||
  code.match(/__reflow_unknown_effect/g)?.length !== 2 ||
  /unknown_value|indirect_jump|esil_value|int1_t|bool uzf|pure/.test(code) ||
  ![
    "void patch",
    "ucf =",
    "uzf =",
    "!ucf",
    "!uzf",
    "0xb8f",
    "0xaba",
    "0x92b",
    "msr1 + (reg1 * 2)",
    "0xb82fa08084278700",
    "id 712",
  ].every((term) => code.includes(term))
) throw Error(code);
const complete = op(0x52c, "ret", "sw_complete", "1,done,=,BREAK", { size: 4 });
for (
  const [effect, expected] of [[complete, "complete"], [
    op(0x60, "trap", "crash", "0,10,TRAP"),
    "trap",
  ]] as const
) {
  const inst = build([block([effect])]).instructions.get(effect.addr)!;
  if (
    !(inst.expr instanceof SystemEffectExpression && inst.expr.terminates &&
      inst.expr.operation === expected)
  ) throw Error(String(inst));
}
for (
  const bad of [
    { val: 0 },
    { opex: undefined },
    { esil: "0x123,rom,=" },
    {
      regs_write: ["pc"],
    },
    { regs_write: ["rom", "pc"] },
    { esil: "rom,0x123,=,BREAK" },
    { esil: "0x123,rom,:=,BREAK" },
    {
      opex: {
        modeled: true,
        external: true,
        microaddr: 0x123,
        operands: [{ type: "imm", value: 0x234 }],
      },
    },
  ]
) {
  const branch = { ...rom(0x10, 0x123), ...bad };
  const inst = build([block([branch])]).instructions.get(0x10)!;
  if (
    !instructionExprs(inst).some((e) => e instanceof UnknownEffectExpression)
  ) throw Error(String(inst));
}
for (
  const bad of [
    { ...complete, regs_write: ["pc"] },
    op(0x60, "trap", "other", "0,10,TRAP"),
    rom(0x10, 0x123, "reg8"),
    { ...rom(0x10, 0x123, "uzf,!"), regs_read: ["ucf"] },
  ]
) {
  const inst = build([block([bad], undefined, bad.fail)]).instructions.get(
    bad.addr,
  )!;
  if (
    !instructionExprs(inst).some((e) => e instanceof UnknownEffectExpression)
  ) throw Error(String(inst));
}
const signed = rom(0x10, 0x123, "sf,of,^,zf,|,!");
const signedBranch = build([block([signed], undefined, 0x18)]).instructions.get(
  0x10,
)!;
if (!(signedBranch.expr instanceof ConditionalEffectExpression)) {
  throw Error(String(signedBranch));
}
if (
  build([block([rom(0x10, 0x123)])], "other").code.includes("__reflow_amducode")
) throw Error("foreign transfer");
const triad = build([
  block(
    [
      op(
        0x48,
        "sub",
        "sub.q t10d, t56d, 0xcfc",
        "0xcfc,t56d,-,DUP,!,zf,:=,DUP,63,SWAP,>>,sf,:=,DUP,255,&,POPCNT,1,&,!,pf,:=,t10d,=",
      ),
      op(0x50, "cjmp", "jcc EZF, 0x5c", "ezf,?{,0x5c,pc,=,}", { cond: "eq" }),
    ],
    0x5c,
    0x58,
  ),
  block([{ ...rom(0x58, 0x70e), opcode: "sw_branch 0xc588" }]),
  block([rom(0x5c, 0x701)]),
]);
if (
  !["ezf", "0x70e", "__builtin_popcountll", "t10d = (t56d - 3324)"].every((x) =>
    triad.code.includes(x)
  )
) throw Error(triad.code);
console.log(
  "PASS AMD patch flags, explicit predicates, ROM exits, completion and unmodeled barriers",
);
