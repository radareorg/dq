import type { InstructionInfo } from "../r2/RadareInterface.ts";
// radare2 decodes some AArch64 scalar FP instructions without ESIL (fsqrt,
// fminnm, fmaxnm). An empty ESIL string reads as a no-op and silently drops
// the result, so spell the scalar forms with the ESIL operations r2 already
// uses for their siblings (SQRT as in frint*, F< selects as in fmin/fmax).

/** Scalar FP register width (`dN` 64, `sN` 32), undefined for other names. */
export function arm64ScalarWidth(name: unknown): 32 | 64 | undefined {
  if (typeof name !== "string") return undefined;
  return /^d\d+$/.test(name) ? 64 : /^s\d+$/.test(name) ? 32 : undefined;
}

/** Replacement ESIL for an AArch64 scalar FP op r2 left without any. */
export function arm64ScalarFloatEsil(op: InstructionInfo): string | undefined {
  if (typeof op?.esil === "string" && op.esil.trim()) return undefined;
  const mnemonic = String(op?.mnemonic ?? "").toLowerCase();
  const operands = Array.isArray(op?.opex?.operands) ? op.opex.operands : [];
  if (operands.some((operand) => operand?.type !== "reg")) return;
  const names = operands.map((operand) => String(operand.value));
  const bits = arm64ScalarWidth(names[0]);
  if (!bits || names.some((name: string) => arm64ScalarWidth(name) !== bits)) {
    return undefined;
  }
  const value = (name: string) => `${bits},${name},F2D`;
  const [dst, a, b] = names;
  if (mnemonic === "fsqrt" && names.length === 2) {
    return `${bits},${value(a)},SQRT,D2F,${dst},=`;
  }
  if (/^f(?:min|max)nm$/.test(mnemonic) && names.length === 3) {
    // Same select r2 emits for fmin/fmax: the NaN-handling difference of
    // the "nm" forms does not change how the source reads.
    const less = `${value(b)},${value(a)},F<`;
    return mnemonic === "fminnm"
      ? `${less},?{,${a},}{,${b},},${dst},=`
      : `${less},!,?{,${a},}{,${b},},${dst},=`;
  }
  return undefined;
}
