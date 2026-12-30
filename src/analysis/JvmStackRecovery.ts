// JVM bytecode uses a per-frame operand stack. Work from the decoded
// instructions, never the native register return-value heuristic.
import { type IRFunction, type IRInstruction, TypeInfo } from "../ir/IR.ts";
import { BinaryOperator as Op, UnaryOperator } from "../ir/IRTypes.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  MemberAccessExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import { parseJavaMethodDescriptor } from "../semantics/JavaTypes.ts";
import type { FunctionType } from "../ir/IRTypes.ts";

// JVM local indexes are fixed by the descriptor. The order of inferred
// register arguments depends on their first use and can omit unused slots.
export function applyJvmSignature(
  sig: FunctionType,
  raw: string | undefined,
  isStatic: boolean,
) {
  const method = parseJavaMethodDescriptor(raw);
  if (!method) return false;
  const type = (name: string, desc: string) =>
    new TypeInfo(
      name,
      desc === "J" || desc === "D" ? 64 : /^[ZBCSIF]$/.test(desc) ? 32 : 0,
    );
  sig.jvmStatic = isStatic;
  sig.parameters = method.parameterSlots.map((slot, i) => ({
    name: "l" + (slot + Number(!isStatic)),
    type: type(method.parameterTypes[i], method.parameterDescriptors[i]),
  }));
  if (!isStatic) {
    sig.parameters.unshift({ name: "l0", type: new TypeInfo(method.owner, 0) });
  }
  sig.returnType = type(method.returnType, method.returnDescriptor);
  sig.returnTypeSource = "r2";
  return true;
}

const arithmetic: Record<string, Op> = {
  add: Op.Add,
  sub: Op.Sub,
  mul: Op.Mul,
  div: Op.Div,
  rem: Op.Mod,
  and: Op.And,
  or: Op.Or,
  xor: Op.Xor,
  shl: Op.Shl,
  shr: Op.Shr,
  ushr: Op.UShr,
};
const comparisons: Record<string, Op> = {
  eq: Op.Eq,
  ne: Op.Ne,
  lt: Op.Lt,
  le: Op.Le,
  gt: Op.Gt,
  ge: Op.Ge,
  null: Op.Eq,
  nonnull: Op.Ne,
};

export function recoverJvmStack(fn: IRFunction): void {
  // At a join the stack may depend on the incoming edge. Never carry the
  // previous block's expression into an unrelated successor.
  for (const block of fn.basicBlocks.values()) {
    const stack: ExprNode[] = [];
    const loads = new Map<number, IRInstruction>();
    for (const inst of block.instructions) {
      lift(inst, stack, loads);
    }
  }
}

function lift(
  inst: IRInstruction,
  stack: ExprNode[],
  loads: Map<number, IRInstruction>,
) {
  const range: [number, number] = [inst.addr, inst.endAddr];
  const text = (inst as IRInstruction & { disasm?: string }).disasm?.trim() ??
    "";
  const [op] = text.split(/\s+/, 2);
  const local = (n: number) => new VarRefExpr(range, "l" + n);
  // A decoded JVM instruction can lack ESIL while its semantics here are complete.
  inst.unlifted = undefined;
  const unknown = (reason = "missing JVM stack operand") => {
    inst.unlifted = [op];
    return CallExpr.unknownValue(range, reason);
  };
  const pop = () => stack.pop() ?? unknown();
  const push = (expr: ExprNode) => {
    stack.push(expr);
    inst.sourceStatement = new BlockNode(range);
  };
  // Loads have already pushed values, not references to mutable locals.
  // Materialize a pending integer load at its original program point
  // before changing its slot, including loads nested in arithmetic.
  const snapshot = (name: string) => {
    walkAst(stack, (read) => {
      if (!(read instanceof VarRefExpr) || read.name !== name) return;
      const load = loads.get(read.addrRange[0]);
      if (!load) return;
      const type = new TypeInfo("int", 32);
      read.name = "saved_" + name + "_" + load.addr.toString(16);
      read.typeInfo = type;
      load.sourceStatement = new VariableDeclNode(
        read.addrRange,
        read.name,
        type,
        new VarRefExpr(read.addrRange, name, type),
      );
    });
  };
  const increment = /^iinc\s+(\d+)\s+(-?\d+)$/.exec(text);
  if (increment) {
    const index = Number(increment[1]);
    let delta = Number(increment[2]);
    // Older radare2 versions print the raw unsigned byte.
    if (index <= 255 && delta >= -128 && delta <= 255) {
      if (delta > 127) delta -= 256;
      const dst = local(index);
      snapshot(dst.name);
      inst.sourceStatement = new AssignmentNode(
        range,
        dst,
        new BinaryExpr(
          range,
          delta < 0 ? Op.Sub : Op.Add,
          local(index),
          new ConstExpr(range, Math.abs(delta)),
        ),
      );
      return;
    }
  }
  const access = /^[ilfda](load|store)(?:_([0-3])|\s+(0x[\da-f]+|\d+))$/i.exec(
    text,
  );
  if (access) {
    const v = local(Number(access[2] ?? access[3]));
    if (access[1] === "load") {
      if (op.startsWith("i")) loads.set(inst.addr, inst);
      push(v);
    } else {
      const value = pop();
      snapshot(v.name);
      inst.sourceStatement = new AssignmentNode(range, v, value);
    }
    return;
  }
  if (/^[ilfda]return$/.test(op)) {
    inst.sourceReturn = pop();
    return;
  }
  if (op === "return") {
    inst.sourceStatement = new ReturnNode(range);
    return;
  }
  const short = /^[ilfd]const_(m1|[0-5])$/.exec(op);
  if (short) {
    push(new ConstExpr(range, short[1] === "m1" ? -1 : Number(short[1])));
    return;
  }
  if (op === "aconst_null") {
    push(new VarRefExpr(range, "null"));
    return;
  }
  if (/^(?:bipush|sipush|ldc|ldc_w|ldc2_w)$/.test(op)) {
    const literal = text.slice(op.length).trim();
    if (/^-?(?:0x[\da-f]+|\d+)$/i.test(literal)) {
      const negative = literal.startsWith("-");
      const magnitude = BigInt(negative ? literal.slice(1) : literal);
      let value = negative ? -magnitude : magnitude;
      // radare2 displays resolved constant pool integers in hexadecimal.
      // Keep all bits until after interpreting the signed JVM value.
      const bits = op === "bipush"
        ? 8
        : op === "sipush"
        ? 16
        : op === "ldc2_w"
        ? 64
        : 32;
      if (
        value !== BigInt.asIntN(bits, value) &&
        value !== BigInt.asUintN(bits, value)
      ) {
        push(unknown("invalid JVM immediate"));
        return;
      }
      value = BigInt.asIntN(bits, value);
      const constant = new ConstExpr(
        range,
        Number.isSafeInteger(Number(value)) ? Number(value) : value,
      );
      constant.javaType = bits === 64 ? "long" : "int";
      push(constant);
    } else {
      try {
        const s = JSON.parse(literal);
        push(
          typeof s === "string"
            ? new ConstExpr(range, s)
            : unknown("unresolved JVM constant"),
        );
      } catch {
        push(unknown("unresolved JVM constant"));
      }
    }
    return;
  }
  if (/^[ilfd](add|sub|mul|div|rem|and|or|xor|shl|shr|ushr)$/.test(op)) {
    const rhs = pop();
    push(new BinaryExpr(range, arithmetic[op.slice(1)], pop(), rhs));
    return;
  }
  if (/^[ilfd]neg$/.test(op)) {
    push(new UnaryExpr(range, UnaryOperator.Neg, pop()));
    return;
  }
  const branch = /^if(?:_([ia]cmp))?(eq|ne|lt|ge|le|gt|null|nonnull)$/.exec(op);
  if (branch) {
    const rhs = branch[1]
      ? pop()
      : branch[2].endsWith("null")
      ? new VarRefExpr(range, "null")
      : new ConstExpr(range, 0);
    inst.sourceCondition = new BinaryExpr(
      range,
      comparisons[branch[2]],
      pop(),
      rhs,
    );
    return;
  }
  if (/^[ilfdabcs]a(load|store)$/.test(op)) {
    const value = op.endsWith("store") ? pop() : undefined;
    const index = pop();
    const element = new ArrayAccessExpr(range, pop(), index);
    if (value) inst.sourceStatement = new AssignmentNode(range, element, value);
    else push(element);
    return;
  }
  if (op === "arraylength") {
    push(new MemberAccessExpr(range, pop(), "length"));
    return;
  }
  const call =
    /^invoke(static|virtual|special|interface)\s+([^()]+)\/([^/(]+)(\(.*)$/
      .exec(text);
  if (call) {
    const name = "L" + call[2] + ";.method." + call[3] + call[4];
    const method = parseJavaMethodDescriptor(name);
    if (method) {
      const argc = method.parameterTypes.length + Number(call[1] !== "static");
      const args = Array.from({ length: argc }, pop).reverse();
      const expr = new CallExpr(range, name, args);
      expr.callKind = "invoke-" + call[1];
      if (method.returnDescriptor === "V") {
        inst.sourceStatement = new ExprStmtNode(range, expr);
      } else push(expr);
      return;
    }
  }
  if (op === "pop") {
    const value = pop();
    inst.sourceStatement = value instanceof CallExpr
      ? new ExprStmtNode(range, value)
      : new BlockNode(range);
    return;
  }
  if (/^(nop|goto|goto_w)$/.test(op)) return;
  // A missing stack effect invalidates the provenance of older values.
  stack.length = 0;
  unknown();
}
