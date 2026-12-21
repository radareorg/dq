import { snapshotBefore } from "../passes/DefinitionState.ts";
import {
  CallExpr,
  ConstExpr,
  type ExprNode,
  MemberAccessExpr,
} from "../ast/HighLevelAST.ts";
import { ConstantExpression, TypeInfo } from "../ir/IR.ts";
import type { IRInstruction } from "../ir/IR.ts";
import type { CallSiteAnalyzerContext } from "../analysis/CallSiteAnalyzer.ts";
import { rustSymbolName } from "./RustTypes.ts";

/** Named Solana imports carry a stable C ABI, independent of Rust's fmt ABI. */
export function solanaLogSignature(target: string) {
  const name = rustSymbolName(target);
  const types = name === "sol_log_"
    ? ["const uint8_t *", "uint64_t"]
    : name === "sol_log_64_"
    ? Array<string>(5).fill("uint64_t")
    : undefined;
  return types && {
    name,
    ret: "void",
    return: "void",
    args: types.map((type, index) => ({ name: `arg${index + 1}`, type })),
  };
}

export function recoverSolanaRustCall(
  ctx: CallSiteAnalyzerContext,
  inst: IRInstruction,
  target: string,
  machineArgs: ExprNode[],
): CallExpr | undefined {
  const arch = ctx.callArgRecovery.archModel();
  const sig = arch.isBpf() && solanaLogSignature(target);
  if (!sig || machineArgs.length !== sig.args.length) return undefined;
  const args = [...machineArgs];
  const range: [number, number] = [inst.addr, inst.endAddr];
  if (sig.name === "sol_log_") {
    const snapshot = snapshotBefore(ctx.argSnapshots, inst);
    const regs = arch.getArgumentRegisters();
    const constant = (index: number): number | undefined => {
      const expr = snapshot?.regs.get(arch.canonicalRegister(regs[index])!);
      if (!(expr instanceof ConstantExpression)) return undefined;
      const value = Number(expr.constant.value);
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    };
    const address = constant(0), length = constant(1);
    if (address === undefined || length === undefined || length > 4096) {
      return undefined;
    }
    const bytes = length ? ctx.r2?.readBytes?.(address, length) : [];
    if (
      !bytes || bytes.length !== length ||
      bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)
    ) {
      return undefined;
    }
    let text: string;
    try {
      text = decodeURIComponent(
        bytes.map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""),
      );
    } catch {
      return undefined;
    }
    const pointer = new CallExpr(
      range,
      "",
      [],
      new TypeInfo("const uint8_t *", 64, true),
    );
    pointer.callee = new MemberAccessExpr(
      range,
      new ConstExpr(range, text, new TypeInfo("&str", 128, true)),
      "as_ptr",
    );
    args[0] = pointer;
    args[1] = new ConstExpr(range, length, TypeInfo.integer(64, false));
  }
  const call = new CallExpr(range, sig.name, args, new TypeInfo("void", 0));
  call.callKind = "extern";
  call.parameterTypes = sig.args.map((a) =>
    a.type.includes("*")
      ? new TypeInfo(a.type, 64, true)
      : TypeInfo.integer(64, false)
  );
  return call;
}
