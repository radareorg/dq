import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  instructionExprs,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { LoopRecoveryPass } from "../src/passes/LoopRecoveryPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, condition: boolean): void {
  if (!condition) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const names = [
  "r0",
  "r1",
  "r2",
  "sp",
  "gp",
  "tp",
  ...Array.from({ length: 24 }, (_, i) => `r${i + 6}`),
  "ep",
  "lp",
  "pc",
];
const profile = {
  alias_info: [
    { role_str: "PC", reg: "pc" },
    { role_str: "SP", reg: "sp" },
    { role_str: "BP", reg: "ep" },
    { role_str: "LR", reg: "lp" },
    ...["r6", "r7", "r8", "r9"].map((reg, i) => ({ role_str: `A${i}`, reg })),
  ],
  reg_info: [
    ...names.map((name, i) => ({
      name,
      size: 32,
      offset: name === "r0" ? -1 : i * 32,
      type_str: "gpr",
    })),
    ...["z", "s", "cy", "ov"].map((name, i) => ({
      name,
      size: 1,
      offset: 1056 + i,
      type_str: "flg",
    })),
  ],
};
const arch = ArchModel.fromRegisterProfile(profile);
assert(
  "V850 zero register recognized without treating ARM r0 as zero",
  arch.isZeroRegister("r0") &&
    !ArchModel.fromRegisterProfile({ reg_info: [{ name: "r0", size: 32 }] })
      .isZeroRegister("r0"),
);
const fixture = JSON.parse(
  await Deno.readTextFile(new URL("fixtures/v850-crc.json", import.meta.url)),
);
const client: any = {
  getRegisterProfile: () => profile,
  getFunctions: () => [{ name: "super_xoriso", addr: 0x9ae7c, size: 52 }],
  getFunctionCFG: () => structuredClone(fixture),
  getFunctionVars: () => [
    { name: "seed", type: "uint32_t", kind: "reg", ref: "r1" },
    { name: "buffer", type: "const uint8_t *", kind: "reg", ref: "tp" },
    { name: "length", type: "uint32_t", kind: "reg", ref: "r6" },
  ],
  getComments: () => [],
  getStrings: () => [],
  getStructsJson: () => [],
  getEnumsJson: () => ({}),
  getCallConventionRegs: () => ({
    ret: "r1",
    args: ["r1", "tp", "r6", "r7", "r8", "r9"],
  }),
};
const ir = new IRBuilder(client).buildIRForFunctionAt(0x9ae7c)!;
const instructions = [...ir.basicBlocks.values()].flatMap((b) =>
  b.instructions
);
assert(
  "hardwired zero bookkeeping does not hide instruction effects",
  !instructions.some((inst) =>
    instructionExprs(inst).some((effect) =>
      effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression &&
      effect.dst.register.name === "r0"
    )
  ),
);
const jump = instructions.find((inst) => inst.addr === 0x9ae86)!;
assert(
  "ESIL PC role resolves to architectural pc",
  jump.expr instanceof AssignExpression &&
    jump.expr.dst instanceof RegisterExpression &&
    jump.expr.dst.register.name === "pc",
);
assert(
  "conditional backedge survives trailing zero write",
  instructions.find((inst) => inst.addr === 0x9aeac)!.expr instanceof
    ConditionalEffectExpression,
);
const ast = new Structurer(client).structure(
  ir,
  new ReachingDefsPass(arch).analyze(ir),
  new LoopRecoveryPass().analyze(ir),
);
const code = new CCodeGenerator().generateFunction(ast);
if (Deno.args.includes("--show")) console.log(code);
assert(
  "checksum byte load, table load and xor survive structuring",
  code.includes("uint8_t") && code.includes("uint32_t") && code.includes(" ^ "),
);
