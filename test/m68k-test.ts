import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function check(ok: boolean, message: string) {
  if (!ok) throw Error(message);
}

const profile = {
  alias_info: [
    { role_str: "PC", reg: "pc" },
    { role_str: "SP", reg: "a7" },
    { role_str: "BP", reg: "a6" },
    { role_str: "R0", reg: "d0" },
  ],
  reg_info: [
    ...Array.from({ length: 8 }, (_, i) => "d" + i),
    ...Array.from({ length: 8 }, (_, i) => "a" + i),
    "pc",
  ].map((name, i) => ({ name, size: 32, offset: i * 32, type_str: "gpr" })),
};
const arch = ArchModel.fromRegisterProfile(profile);
check(
  arch.isM68k() && !ArchModel.fromRegisterProfile().isM68k(),
  "m68k profile",
);

function op(
  addr: number,
  bytes: string,
  opcode: string,
  type: string,
  extra = {},
) {
  return {
    addr,
    bytes,
    opcode,
    type,
    size: bytes.length / 2,
    esil: "",
    ...extra,
  };
}
function build(ops: ReturnType<typeof op>[], comment = "", amiga = true) {
  const r2 = {
    getRegisterProfile: () => profile,
    getFunctions:
      () => [{ addr: 0x502, name: "sample", size: 0x100, callconv: "m68k" }],
    getFunctionCFG: () => ({ blocks: [{ addr: 0x502, ops, succs: [] }] }),
    getFunctionVars: () => [],
    getCallConventionRegs: () => ({ ret: "d0", args: ["^-"] }),
    getFunctionType: (name: string) =>
      name === "OpenLibrary"
        ? {
          ret: "void *",
          ret_reg: "d0",
          args: [
            { name: "name", type: "const char *", loc: "a1" },
            { name: "version", type: "uint32_t", loc: "d0" },
          ],
        }
        : undefined,
    getComments: () => [{ addr: 0x50c, comment }],
    getAmigaGlobals: () =>
      amiga
        ? new Map([[0x3d7c, "IntuitionBase"], [0x40f0, "SysBase"]])
        : undefined,
    getStringAt: (addr: number) =>
      addr === 0x114
        ? { string: "intuition.library" }
        : addr === 0x185
        ? { string: "Read_RS" }
        : null,
    getNameAt: (addr: number) => addr === 0x299c ? "sym.createPort" : undefined,
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  } as any;
  const fn = new IRBuilder(r2).buildIRForFunctionAt(0x502)!;
  const snapshots = new ReachingDefsPass(arch).analyze(fn);
  const code = new CCodeGenerator().generateFunction(
    new Structurer(r2).structure(fn, snapshots),
  );
  return { code, instructions: fn.basicBlocks.get(0x502)!.instructions };
}

const call = op(0x50c, "4eaefdd8", "jsr -0x228(a6)", "ucall");
const annotation = "exec.library.OpenLibrary";
const library = build([
  op(0x502, "2c6c9582", "movea.l -0x6a7e(a4), a6", "mov", { ptr: 0x40f0 }),
  op(0x506, "7001", "moveq 0x1, d0", "mov"),
  op(0x508, "43fafc0a", "lea.l 0x114(pc), a1", "lea", { ptr: 0x114 }),
  call,
  op(0x510, "2940920e", "move.l d0, -0x6df2(a4)", "mov", { ptr: 0x3d7c }),
  op(0x514, "4e75", "rts", "ret"),
], annotation);
check(
  library.code.includes('IntuitionBase = OpenLibrary("intuition.library", 1);'),
  library.code,
);
const local = build([
  op(0x574, "42a7", "clr.l -(a7)", "mov"),
  op(0x576, "487afc0d", "pea.l 0x185(pc)", "push", { ptr: 0x185 }),
  op(0x57a, "61002420", "bsr.w 0x299c", "call", { jump: 0x299c }),
  op(0x57e, "2f400040", "move.l d0, 0x40(a7)", "mov"),
  op(0x582, "508f", "addq.l 0x8, a7", "add"),
  op(0x584, "4e75", "rts", "ret"),
]);
check(local.code.includes('createPort("Read_RS", 0)'), local.code);
check(
  local.instructions[3].expr?.toString().includes("0x38") === true &&
    !local.instructions[4].expr,
  "folded pushes must also adjust stack references and cleanup",
);

const word = op(0x502, "360d", "move.w a5, d3", "mov");
const extend = op(0x504, "48c3", "ext.l d3", "cast");
const store = op(0x506, "2083", "move.l d3, (a0)", "mov");
const ret = op(0x508, "4e75", "rts", "ret");
const bit = build([
  op(0x502, "08020009", "btst.l 0x9, d2", "acmp"),
  op(0x506, "6604", "bne.b 0x50c", "cjmp", { jump: 0x50c, fail: 0x508 }),
]);
check(
  bit.instructions[1].expr?.toString().includes("(d2 & 512) != 0") === true,
  "BTST feeds BNE",
);
const field = build([
  op(0x502, "e8c00782", "bftst d0{30:2}", "acmp"),
  op(0x506, "56c2", "sne.b d2", "mov"),
]);
check(
  field.instructions[1].expr?.toString().includes("(d0 & 3) != 0") === true,
  "BFTST uses MSB numbering and feeds SNE",
);
const copy = build([op(0x502, "12d8", "move.b (a0)+, (a1)+", "mov")]);
check(
  copy.instructions[0].exprs?.length === 3 &&
    copy.instructions[0].exprs[0].toString().includes("*(a1) = *(a0)"),
  "copy before incrementing both pointers",
);
const multiple = build([
  op(0x502, "48e08772", "movem.l d0/d5-d7/a1-a3/a6, -(a0)", "mov"),
]);
const stores = multiple.instructions[0].exprs;
check(
  stores?.length === 9 && stores[0].toString().endsWith("= d0") &&
    stores[7].toString().endsWith("= a6") &&
    stores[8].toString() === "a0 = (a0 - 32)",
  "MOVEM stores the reversed mask in memory order and updates the base once",
);
const signed = build([word, extend, store, ret]);
check(
  signed.code.includes("(int16_t)a5") && !signed.code.includes("0xffff") &&
    !signed.code.includes("d3 = (d3)"),
  signed.code,
);
const partial = build([word, store, ret]);
check(
  partial.code.includes("0xffff0000") &&
    !partial.code.includes("& 0xffff) & 0xffff"),
  partial.code,
);
const interleaved = (reg: string) =>
  build([
    word,
    op(0x504, reg === "a3" ? "d7c7" : "dbc7", "adda.l d7, " + reg, "add"),
    op(0x506, "48c3", "ext.l d3", "cast"),
    op(0x508, "2083", "move.l d3, (a0)", "mov"),
    op(0x50a, "4e75", "rts", "ret"),
  ]);
check(
  !interleaved("a3").instructions[0].expr &&
    !!interleaved("a5").instructions[0].expr,
  "only fold the copy when its source stays live",
);
const masked = build([
  op(0x502, "0243001f", "andi.w 0x1f, d3", "and"),
  store,
  ret,
]);
check(
  masked.code.includes("0xffff001f") && !masked.code.includes(" | "),
  masked.code,
);
const byte = build([
  op(0x502, "1602", "move.b d2, d3", "mov"),
  op(0x504, "4883", "ext.w d3", "cast"),
  op(0x506, "48c3", "ext.l d3", "cast"),
  op(0x508, "2083", "move.l d3, (a0)", "mov"),
  op(0x50a, "4e75", "rts", "ret"),
]);
check(
  byte.code.includes("(int8_t)d2") && !byte.code.includes("0xffffff00"),
  byte.code,
);

for (
  const result of [
    build([call]),
    build([call], annotation, false),
    build([call], "custom comment about exec.library.OpenLibrary"),
    build([op(0x50c, "4eadfdd8", "jsr -0x228(a5)", "ucall")], annotation),
  ]
) {
  check(!result.code.includes("OpenLibrary("), result.code);
}
