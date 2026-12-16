import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { swiftLiteralGetterValues } from "../src/semantics/SwiftLiteralGetter.ts";

const frame = [
  "sub sp, sp, 0x20",
  "stp x29, x30, [sp, 0x10]",
  "add x29, sp, 0x10",
  "str x8, [sp, 8]",
  "ldrb w0, [x20]",
  "bl 0x2000",
  "ldr x8, [sp, 8]",
  "str x0, [x8]",
  "str x1, [x8, 8]",
  "ldp x29, x30, [sp, 0x10]",
  "add sp, sp, 0x20",
  "ret",
];
const arm = (offset: number) => [
  "adrp x0, 0x6000",
  "add x0, x0, " + offset,
  "mov w8, 1",
  "mov x1, x8",
  "mov w8, 1",
  "and w2, w8, 1",
  "bl 0x5000",
  "str x0, [sp]",
  "str x1, [sp, 8]",
  "b 0x20b4",
];
// Test tag 2 before the default tag 1. Both the instruction order and
// the order of the static bytes differ from the tag order.
const helper = [
  "sub sp, sp, 0x30",
  "stp x29, x30, [sp, 0x20]",
  "add x29, sp, 0x20",
  "stur w0, [x29, -0xc]",
  "sturb wzr, [x29, -8]",
  "sturb w0, [x29, -8]",
  "and w8, w0, 0xff",
  "cbz w8, 0x2064",
  "b 0x2024",
  "ldur w8, [x29, -0xc]",
  "and w8, w8, 0xff",
  "subs w8, w8, 2",
  "b.eq 0x203c",
  "b 0x2038",
  "b 0x208c",
  ...arm(0),
  ...arm(4),
  ...arm(2),
  "ldr x0, [sp]",
  "ldr x1, [sp, 8]",
  "ldp x29, x30, [sp, 0x20]",
  "add sp, sp, 0x30",
  "ret",
];
const literal =
  "$sSS21_builtinStringLiteral17utf8CodeUnitCount7isASCIISSBp_BwBi1_tcfC";
function recover(
  code = helper,
  wrapper = frame,
  symbol = literal,
  data = [65, 0, 66, 0, 67, 0],
) {
  const host = {
    getOpsAt: (at: number, count: number) =>
      (at === 0x1000 ? wrapper : at === 0x2000 ? code : []).slice(0, count).map(
        (opcode, i) => {
          const mnemonic = opcode.split(" ")[0];
          return {
            addr: at + i * 4,
            size: 4,
            opcode,
            mnemonic,
            type: mnemonic === "bl" ? "call" : undefined,
            jump: Number(opcode.match(/0x[\da-f]+$/)?.[0]),
          };
        },
      ),
    readReadOnlyBytes: (at: number, n: number) =>
      data.slice(at - 0x6000, at - 0x6000 + n),
  } as unknown as Radare2Interface;
  return swiftLiteralGetterValues(
    host,
    0x1000,
    3,
    (_, op) => op.jump === 0x5000 ? symbol : undefined,
  );
}
if (recover()?.join() !== "C,B,A") throw Error("wrong literal order");
for (
  const [i, replacement] of [
    [7, "cbz w9, 0x2064"],
    [8, "b 0x2020"],
    [11, "subs w8, w8, 0"],
    [12, "b.ne 0x203c"],
    [14, "b 0x9000"],
    [17, "mov w8, 2"],
    [19, "mov w8, 0"],
    [21, "bl 0x5004"],
    [23, "str x1, [sp, 0x10]"],
    [24, "b 0x20b8"],
    [46, "ldr x1, [sp]"],
    [49, "br x8"],
  ] as const
) {
  if (recover(helper.with(i, replacement))) throw Error(replacement);
}
if (
  recover(helper, frame.with(6, "ldr x8, [sp]")) ||
  recover(helper, frame.with(8, "str x0, [x8, 8]")) ||
  recover(helper, frame, "$sSS10lowercasedSSyF") ||
  recover(helper, frame, literal, []) ||
  recover(helper, frame, literal, [255, 0, 66, 0, 67, 0])
) throw Error("unverified literal");
