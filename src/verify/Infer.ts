import {
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import type { Contract } from "./Contract.ts";
import { armArithmetic, operations } from "./IntegerIR.ts";
import { rvArithmetic, rvReturn } from "./RV64.ts";

export function renderInteger(
  expr: IRExpression,
  resolve: (name: string) => string,
): string {
  if (expr instanceof ConstantExpression) return String(expr.constant.value);
  if (expr instanceof RegisterExpression) return resolve(expr.register.name);
  if (
    expr instanceof BinaryOpExpression && operations.has(expr.op) &&
    !expr.floating
  ) {
    const text = `(${renderInteger(expr.left, resolve)} ${expr.op} ${
      renderInteger(expr.right, resolve)
    })`;
    if (text.length > 4096) throw Error("inferred expression too large");
    return text;
  }
  throw Error("cannot represent this expression in a contract");
}

// Compose assignments in program order. Callers must verify the candidate
// against the full machine model before displaying it as an inferred contract.
export function infer(
  code: ReadonlyMap<number, number>,
  entry: number,
  arch = "aarch64",
): Contract {
  if (arch !== "aarch64" && arch !== "rv64") {
    throw Error("unknown inference architecture");
  }
  const rv = arch === "rv64";
  const values = new Map<string, string>();
  let bits: 32 | 64 | undefined;
  for (let i = 0; i < 256; i++) {
    const pc = entry + i * 4, word = code.get(pc);
    if (word === undefined) throw Error("missing instruction");
    if (word === (rv ? rvReturn : 0xd65f03c0)) {
      const returns = values.get(rv ? "x10" : bits === 32 ? "w0" : "x0");
      if (!returns || !bits) throw Error("no explicit integer return value");
      return { arch, bits, returns };
    }
    if (!rv && word === 0xd503201f) continue;
    const write = rv ? rvArithmetic(word) : armArithmetic(word);
    if (!write) throw Error("cannot infer at 0x" + pc.toString(16));
    if (write.destination === null) continue;
    const width = write.value.integer?.bits;
    if ((width !== 32 && width !== 64) || (bits && width !== bits)) {
      throw Error("inference requires uniform widths");
    }
    bits = width;
    const dst = !rv && write.destination === 31
      ? "sp"
      : (bits === 32 ? "w" : "x") + write.destination;
    const text = renderInteger(write.value, (name) => {
      if (name === "sp" && width === 32) throw Error("cannot infer WSP");
      return values.get(name) ?? name;
    });
    values.set(dst, text);
  }
  throw Error("inference limit");
}
