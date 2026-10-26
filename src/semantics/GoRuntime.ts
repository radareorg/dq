import {
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
} from "../ast/HighLevelAST.ts";
import { forEachStatementList, walkAst } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { goSymbolName } from "./GoTypes.ts";

function byteString(bytes: readonly number[]): string | undefined {
  try {
    return decodeURIComponent(
      bytes.map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""),
    );
  } catch {
    return undefined;
  }
}
function prefix(text: string, length: number): string | undefined {
  let bytes = 0, result = "";
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    const width = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + width > length) break;
    result += char;
    bytes += width;
    if (bytes === length) break;
  }
  return bytes === length ? result : undefined;
}
/** Recover only complete print transactions. Unknown runtime work stays visible. */
export function recoverGoRuntime(fn: FunctionNode, r2: Radare2Interface): void {
  walkAst(fn.body, (n) => {
    if (n instanceof CallExpr && n.targetAddr !== undefined) {
      n.func = r2.getGoFunctionAt?.(n.targetAddr)?.name ?? n.func;
    }
  });
  const name = (call: CallExpr) =>
    goSymbolName(call.func).replace(/\.abi0$/, "");
  forEachStatementList(fn.body.statements, (list) => {
    for (let i = 0; i < list.length; i++) {
      const start = list[i];
      if (
        !(start instanceof ExprStmtNode) || !(start.expr instanceof CallExpr) ||
        name(start.expr) !== "runtime.printlock"
      ) continue;
      const calls: CallExpr[] = [];
      let end = i + 1;
      for (; end < list.length; end++) {
        const stmt = list[end];
        if (
          !(stmt instanceof ExprStmtNode) || !(stmt.expr instanceof CallExpr)
        ) break;
        if (name(stmt.expr) === "runtime.printunlock") break;
        calls.push(stmt.expr);
      }
      const unlock = list[end];
      if (
        !(unlock instanceof ExprStmtNode) ||
        !(unlock.expr instanceof CallExpr) ||
        name(unlock.expr) !== "runtime.printunlock"
      ) continue;
      const recovered: ExprNode[] = [];
      const types: TypeInfo[] = [];
      let valid = true;
      for (const call of calls) {
        const target = name(call);
        let args: ExprNode[];
        if (
          target === "runtime.printstring" && call.args.length === 2 &&
          call.args[1] instanceof ConstExpr &&
          typeof call.args[1].value === "number"
        ) {
          const length = call.args[1].value, value = call.args[0];
          let text: string | undefined;
          if (!Number.isSafeInteger(length) || length < 0 || length > 65536) {
            valid = false;
            break;
          }
          if (value instanceof ConstExpr) {
            if (typeof value.value === "string") {
              text = prefix(value.value, length);
            } else {
              const bytes = r2.readBytes?.(value.value, length);
              if (bytes?.length === length) text = byteString(bytes);
            }
          }
          if (text === undefined) {
            valid = false;
            break;
          }
          args = [
            new ConstExpr(call.addrRange, text, new TypeInfo("string", 0)),
          ];
        } else if (
          /^runtime\.print(?:int|uint|bool)$/.test(
            target,
          ) && call.args.length === 1
        ) args = call.args;
        else if (target === "runtime.printsp" && !call.args.length) {
          args = [new ConstExpr(call.addrRange, " ")];
        } else if (target === "runtime.printnl" && !call.args.length) {
          args = [new ConstExpr(call.addrRange, "\n")];
        } else {
          valid = false;
          break;
        }
        recovered.push(...args);
        const type = target === "runtime.printbool"
          ? new TypeInfo("bool", 8)
          : target === "runtime.printint"
          ? TypeInfo.integer(64)
          : target === "runtime.printuint"
          ? TypeInfo.integer(64, false)
          : args[0]?.typeInfo ?? new TypeInfo("string", 0);
        types.push(...args.map(() => type));
      }
      if (valid) {
        // One builtin invocation preserves the original print transaction's lock.
        const call = new CallExpr(
          [start.addrRange[0], unlock.addrRange[1]],
          "print",
          recovered,
          new TypeInfo("void", 0),
        );
        call.parameterTypes = types;
        list.splice(i, end - i + 1, new ExprStmtNode(call.addrRange, call));
      }
    }
  });
}
