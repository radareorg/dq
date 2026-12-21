import { inferWrapper } from "./Wrapper.ts";
import { inferCallSetup } from "./CallSetup.ts";
import { inferFlow } from "./InferFlow.ts";
import { earlyReturns } from "./EarlyReturns.ts";
import { branchReturn } from "./BranchInference.ts";
import { prologue } from "./Prologue.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import type { Contract } from "./Contract.ts";
import { operations } from "./IntegerIR.ts";
import { registerName, targetFor } from "./Targets.ts";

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
    if (
      expr.op === "|" && expr.left instanceof ConstantExpression &&
      expr.left.constant.value === 0
    ) return renderInteger(expr.right, resolve);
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
  try {
    return inferReturn(code, entry, arch);
  } catch (error) {
    const partial = arch === "aarch64" &&
      (branchReturn(code, entry, renderInteger) ?? inferFlow(code, entry) ??
        earlyReturns(code, entry) ??
        inferWrapper(code, entry) ?? prologue(code, entry) ??
        inferCallSetup(code, entry));
    if (partial) return partial;
    throw error;
  }
}
function inferReturn(
  code: ReadonlyMap<number, number>,
  entry: number,
  arch = "aarch64",
): Contract {
  const target = targetFor(arch);
  const values = new Map<string, string>();
  let bits: 32 | 64 | undefined;
  for (let i = 0; i < 256; i++) {
    const pc = entry + i * 4, word = code.get(pc);
    if (word === undefined) throw Error("missing instruction");
    if (word === target.ret) {
      const returns = values.get(
        registerName(target, target.result, bits ?? 64),
      );
      if (!returns || !bits) throw Error("no explicit integer return value");
      return { arch: target.arch, bits, returns };
    }
    if (target.arch === "aarch64" && bits === 64 && (word >>> 26) === 5) {
      const destination = pc + ((word << 6) >> 6) * 4;
      if (!code.has(destination)) {
        // Describe the outgoing argument registers written by this wrapper.
        // Do not guess the callee's return value or total parameter count.
        const args: string[] = [];
        for (let n = 0; n < 8; n++) {
          const value = values.get("x" + n);
          if (!value) break;
          args.push(value);
        }
        if (args.length) {
          return {
            arch: target.arch,
            bits,
            tail: { target: "0x" + destination.toString(16), args },
          };
        }
      }
    }
    if (word === target.nop) continue;
    const write = target.arithmetic(word);
    if (!write) throw Error("cannot infer at 0x" + pc.toString(16));
    if (write.destination === null) continue;
    const width = write.value.integer?.bits;
    if ((width !== 32 && width !== 64) || (bits && width !== bits)) {
      throw Error("inference requires uniform widths");
    }
    bits = width;
    const dst = registerName(target, write.destination, bits);
    const text = renderInteger(write.value, (name) => {
      if (name === "sp" && width === 32) throw Error("cannot infer WSP");
      return values.get(name) ?? name;
    });
    values.set(dst, text);
  }
  throw Error("inference limit");
}
