import {
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  type ExprNode,
  ExprStmtNode,
  type FunctionNode,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import {
  decodeSwiftSmallString,
  lowerSwiftSmallStringValue,
} from "./SwiftABI.ts";
import { swiftMetadataCacheType } from "./SwiftRuntime.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";

/** Source arguments after proving the existential payload and both options. */
export function swiftPrintArguments(
  print: CallExpr,
  values: ExprNode[],
  separator: string,
  terminator: string,
) {
  print.args = values.slice();
  const labels = values.map(() => "_");
  function option(label: string, value: string) {
    print.args.push(
      new ConstExpr(print.addrRange, value, swiftStringTypeInfo()),
    );
    labels.push(label);
  }
  if (separator !== " ") option("separator", separator);
  if (terminator !== "\n") option("terminator", terminator);
  print.argumentLabels = labels;
}

/** Verify the single-element count and recover the two String arguments.
 * The ordinary call signature can omit these registers on Swift imports. */
function printOptions(
  ir: IRFunction,
  start: number,
  end: number,
  r2: Radare2Client,
): { separator: string; terminator: string } | undefined {
  const block = [...ir.basicBlocks.values()].find((b) =>
    b.addr <= start && end < b.endAddr
  );
  if (!block) return;
  const constants = new Map<string, number | bigint>();
  const loads = new Map<string, number>();
  let countAddress: number | undefined;
  for (const inst of block.instructions) {
    if (inst.addr <= start) continue;
    if (inst.addr === end) {
      if (inst.callTarget !== "Swift.print" || countAddress === undefined) {
        return;
      }
      const count = r2.readReadOnlyBytes?.(countAddress, 8);
      if (
        !count || count.length !== 8 || count[0] !== 1 ||
        count.slice(1).some(Boolean)
      ) return;
      const stringAt = (reg: number) => {
        const data = constants.get("x" + reg);
        const tag = constants.get("x" + (reg + 1));
        if (data !== undefined && tag !== undefined) {
          return decodeSwiftSmallString(data, tag);
        }
      };
      const separator = stringAt(1), terminator = stringAt(3);
      if (separator === undefined || terminator === undefined) return;
      return { separator, terminator };
    }
    if (
      inst.isCall() || inst.isJump() || inst.unlifted?.length ||
      instructionHasStateBarrier(inst)
    ) return;
    for (const effect of instructionExprs(inst)) {
      if (!(effect instanceof AssignExpression)) return;
      const { dst, src } = effect;
      if (dst instanceof RegisterExpression) {
        const reg = dst.register.name.replace(/^w(?=\d)/, "x");
        if (reg === "x0") return;
        constants.delete(reg);
        loads.delete(reg);
        if (src instanceof ConstantExpression) {
          const value = src.constant.value;
          if (typeof value === "bigint" || Number.isSafeInteger(value)) {
            constants.set(
              reg,
              reg === dst.register.name
                ? value
                : BigInt.asUintN(32, BigInt(value)),
            );
          }
        }
        if (
          src instanceof MemoryExpression && inst.refs?.length === 1 &&
          inst.refs[0].addr !== undefined
        ) {
          loads.set(reg, inst.refs[0].addr);
        }
      } else if (
        dst instanceof MemoryExpression && dst.memref.base?.name === "x0" &&
        dst.memref.offset === 16 && src instanceof RegisterExpression
      ) {
        countAddress = loads.get(src.register.name);
      }
    }
  }
}

/** A Swift [Any] allocation has a 32-byte header, followed by 32 bytes
 * per existential. A String occupies the first two words and its type
 * metadata the fourth. Only remove the setup if nothing else uses it. */
export function recoverSwiftLiteralPrint(
  fn: FunctionNode,
  ir: IRFunction,
  r2: Radare2Client,
) {
  const stmts = fn.body.statements;
  for (let i = 0; i < stmts.length; i++) {
    const array = stmts[i];
    if (!(array instanceof VariableDeclNode) || array.name !== "x0") continue;
    const alloc = array.initializer;
    if (!(alloc instanceof CallExpr) || alloc.func !== "swift_allocObject") {
      continue;
    }
    const [type, bytes, alignment] = alloc.args;
    if (
      alloc.args.length !== 3 ||
      !(bytes instanceof ConstExpr) || Number(bytes.value) !== 64 ||
      !(alignment instanceof ConstExpr) || Number(alignment.value) !== 7 ||
      !(type instanceof CallExpr) ||
      !type.func.includes("swift_instantiateConcreteTypeFromMangledName") ||
      !(type.args[0] instanceof UnaryExpr) || type.args[0].op !== "&" ||
      !(type.args[0].operand instanceof VarRefExpr) ||
      !type.args.slice(1).every((arg) => arg instanceof ConstExpr) ||
      swiftMetadataCacheType(type.args[0].operand.name) !==
        "_ContiguousArrayStorage"
    ) continue;

    let j = i + 1;
    // ARC cleanup may leave an unused copy of the allocation.
    const copy = stmts[j];
    if (
      copy instanceof VariableDeclNode &&
      copy.initializer instanceof VarRefExpr &&
      copy.initializer.name === array.name &&
      !someAst(
        stmts.slice(j + 1),
        (n) => n instanceof VarRefExpr && n.name === copy.name,
      )
    ) j++;
    const metadata = stmts[j++];
    if (
      !(metadata instanceof VariableDeclNode) ||
      !(metadata.initializer instanceof MemExpr) ||
      !(metadata.initializer.expr instanceof VarRefExpr) ||
      !/(?:\btype_metadata_for_Swift\.String|(?:^|\.)_?\$sSSN)$/.test(
        metadata.initializer.expr.name,
      )
    ) continue;
    const stores = new Map<number, AssignmentNode>();

    for (; j < stmts.length; j++) {
      const store = stmts[j];
      if (
        !(store instanceof AssignmentNode) || !(store.target instanceof MemExpr)
      ) break;
      const addr = store.target.expr;
      if (
        !(addr instanceof BinaryExpr) || addr.op !== "+" ||
        !(addr.left instanceof VarRefExpr) || addr.left.name !== array.name ||
        !(addr.right instanceof ConstExpr) ||
        stores.has(Number(addr.right.value))
      ) break;
      stores.set(Number(addr.right.value), store);
    }
    const print = stmts[j];
    if (
      stores.size !== 4 || !(print instanceof ExprStmtNode) ||
      !(print.expr instanceof CallExpr) || print.expr.func !== "Swift.print"
    ) continue;
    const args = print.expr.args;
    if (
      args.length && (
        !(args[0] instanceof VarRefExpr) || args[0].name !== array.name ||
        !args.slice(1).every((arg) => arg instanceof ConstExpr)
      )
    ) continue;
    const header = stores.get(16)?.value, tag = stores.get(56)?.value;
    const data = stores.get(32)?.value, discriminator = stores.get(40)?.value;
    if (
      !(header instanceof MemExpr) || !(header.expr instanceof VarRefExpr) ||
      !(tag instanceof VarRefExpr) || tag.name !== metadata.name ||
      !(data instanceof ConstExpr) || !(discriminator instanceof ConstExpr)
    ) continue;
    const value = lowerSwiftSmallStringValue(data, discriminator);
    if (
      !value || someAst(stmts.slice(j + 1), (n) =>
        n instanceof VarRefExpr &&
        (n.name === array.name || n.name === metadata.name))
    ) continue;
    const options = printOptions(
      ir,
      alloc.addrRange[0],
      print.expr.addrRange[0],
      r2,
    );
    if (!options) continue;
    swiftPrintArguments(
      print.expr,
      [value],
      options.separator,
      options.terminator,
    );
    stmts.splice(i, j - i);
  }
}
