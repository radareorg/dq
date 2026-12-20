import type { TypeMetadata } from "../ir/IRTypes.ts";
import {
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
} from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
  forEachStatementList,
  rewriteExpressions,
  walkAst,
} from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { TypeKind } from "../ir/IRTypes.ts";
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

/** Go strings are byte spans. Never accept the rest of r2's C-string scan. */
export function goStringValue(
  data: ExprNode,
  length: ExprNode,
  r2: Pick<Radare2Interface, "readBytes">,
): ExprNode | undefined {
  const type = new TypeInfo("string", 0);
  if (length instanceof ConstExpr && typeof length.value === "number") {
    const size = length.value;
    if (!Number.isSafeInteger(size) || size < 0) return undefined;
    if (!size && !containsObservableEffect(data)) {
      return new ConstExpr(data.addrRange, "", type);
    }
    if (data instanceof ConstExpr) {
      let text: string | undefined;
      if (typeof data.value === "string") text = prefix(data.value, size);
      else if (size <= 65536) {
        const bytes = r2.readBytes?.(Number(data.value), size);
        if (bytes?.length === size) text = byteString(bytes);
      }
      if (text !== undefined) return new ConstExpr(data.addrRange, text, type);
      // An unresolved literal has lost its backing address: keep the call.
      if (typeof data.value === "string") return undefined;
    }
  } else if (data instanceof ConstExpr && typeof data.value === "string") {
    return undefined;
  }
  return new CallExpr(data.addrRange, "unsafe.String", [
    bytePointer(data),
    length,
  ], type);
}

function bytePointer(data: ExprNode): CastExpr {
  return new CastExpr(
    data.addrRange,
    { ...TypeInfo.pointer(new TypeInfo("byte", 8)), kind: TypeKind.Pointer },
    data,
  );
}

function byteSlice(data: ExprNode, length: ExprNode): CallExpr | undefined {
  if (data instanceof ConstExpr && typeof data.value === "string") {
    return undefined;
  }
  return new CallExpr(data.addrRange, "unsafe.Slice", [
    bytePointer(data),
    length,
  ], new TypeInfo("[]byte", 0));
}

/** Recover established runtime operations; unresolved aggregate layouts stay explicit. */
export function recoverGoRuntime(fn: FunctionNode, r2: Radare2Interface): void {
  const functionName = goSymbolName(fn.name);
  walkAst(fn.body, (n) => {
    if (n instanceof CallExpr && n.targetAddr !== undefined) {
      n.func = r2.getGoFunctionAt?.(n.targetAddr)?.name ?? n.func;
    }
  });
  const name = (call: CallExpr) =>
    goSymbolName(call.func).replace(/\.abi(?:0|internal)$/i, "");
  rewriteExpressions(fn.body, (node) => {
    if (!(node instanceof CallExpr) || node.callee) return node;
    const target = name(node), args = node.args;
    if (
      target === "internal/bytealg.IndexByteString" && args.length === 3 &&
      functionName !== "strings.IndexByte"
    ) {
      const text = goStringValue(args[0], args[1], r2);
      if (!text) return node;
      const call = new CallExpr(node.addrRange, "strings.IndexByte", [
        text,
        args[2],
      ], new TypeInfo("int", 64));
      call.parameterTypes = [
        new TypeInfo("string", 0),
        TypeInfo.integer(8, false),
      ];
      return call;
    }
    if (
      target === "runtime.cmpstring" && args.length === 4 &&
      functionName !== "strings.Compare"
    ) {
      const left = goStringValue(args[0], args[1], r2);
      const right = goStringValue(args[2], args[3], r2);
      if (left && right) {
        return new CallExpr(
          node.addrRange,
          "strings.Compare",
          [left, right],
          new TypeInfo("int", 64),
        );
      }
    }
    return node;
  });
  forEachStatementList(fn.body.statements, (list) => {
    for (let i = 0; i < list.length; i++) {
      const start = list[i];
      if (
        start instanceof ExprStmtNode && start.expr instanceof CallExpr &&
        !start.expr.callee
      ) {
        const call = start.expr, target = name(call), args = call.args;
        if (target === "runtime.memclrNoHeapPointers" && args.length === 2) {
          const slice = byteSlice(args[0], args[1]);
          if (slice) {
            start.expr = new CallExpr(
              call.addrRange,
              "clear",
              [slice],
              new TypeInfo("void", 0),
            );
          }
        } else if (
          target === "runtime.memmove" && args.length === 3 &&
          !args.some((arg) => containsObservableEffect(arg))
        ) {
          const dst = byteSlice(args[0], args[2]),
            src = byteSlice(args[1], args[2]);
          if (dst && src) {
            start.expr = new CallExpr(
              call.addrRange,
              "copy",
              [dst, src],
              new TypeInfo("int", 64),
            );
          }
        }
      }
      if (
        !(start instanceof ExprStmtNode) || !(start.expr instanceof CallExpr) ||
        start.expr.callee ||
        name(start.expr) !== "runtime.printlock"
      ) continue;
      const calls: CallExpr[] = [];
      let end = i + 1;
      for (; end < list.length; end++) {
        const stmt = list[end];
        if (
          !(stmt instanceof ExprStmtNode) || !(stmt.expr instanceof CallExpr) ||
          stmt.expr.callee
        ) break;
        if (name(stmt.expr) === "runtime.printunlock") break;
        calls.push(stmt.expr);
      }
      const unlock = list[end];
      if (
        !(unlock instanceof ExprStmtNode) ||
        !(unlock.expr instanceof CallExpr) ||
        unlock.expr.callee ||
        name(unlock.expr) !== "runtime.printunlock"
      ) continue;
      const recovered: ExprNode[] = [];
      const types: TypeMetadata[] = [];
      let valid = true;
      for (const call of calls) {
        const target = name(call);
        let args: ExprNode[];
        if (
          target === "runtime.printstring" && call.args.length === 2
        ) {
          const text = goStringValue(call.args[0], call.args[1], r2);
          if (!text) {
            valid = false;
            break;
          }
          args = [text];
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
        const line = printlnArguments(recovered, types);
        // One builtin invocation preserves the original print transaction's lock.
        const call = new CallExpr(
          [start.addrRange[0], unlock.addrRange[1]],
          line ? "println" : "print",
          line?.args ?? recovered,
          new TypeInfo("void", 0),
        );
        call.parameterTypes = line?.types ?? types;
        list.splice(i, end - i + 1, new ExprStmtNode(call.addrRange, call));
      }
    }
  });
}

/** println supplies exactly one space between operands and a final newline. */
function printlnArguments(
  args: ExprNode[],
  types: TypeMetadata[],
): { args: ExprNode[]; types: TypeMetadata[] } | undefined {
  const literal = (expr: ExprNode, text: string) =>
    expr instanceof ConstExpr && expr.value === text;
  if (
    args.length === 1 && args[0] instanceof ConstExpr &&
    typeof args[0].value === "string" && args[0].value.endsWith("\n")
  ) {
    return {
      args: [
        new ConstExpr(
          args[0].addrRange,
          args[0].value.slice(0, -1),
          args[0].typeInfo,
        ),
      ],
      types,
    };
  }
  if (!args.length || !literal(args.at(-1)!, "\n")) return undefined;
  const values = args.slice(0, -1);
  if (values.length % 2 === 0 && values.length !== 0) return undefined;
  if (values.some((expr, i) => i % 2 === 1 && !literal(expr, " "))) {
    return undefined;
  }
  return {
    args: values.filter((_, i) => i % 2 === 0),
    types: types.slice(0, -1).filter((_, i) => i % 2 === 0),
  };
}
