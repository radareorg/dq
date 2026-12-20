import {
  ArrayAccessExpr,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import type { IRExpression } from "../ir/IR.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";
import { isBooleanShaped } from "../ast/Condition.ts";

/** BPF GPR arithmetic is 64-bit; ALU32 ESIL already carries truncation masks. */
export function normalizeBpfIntegerWidths(fn: FunctionNode): void {
  const word = TypeInfo.integer(64, false);
  for (const parameter of fn.signature.parameters) {
    if (parameter.type.name === "int64_t") parameter.type = word;
  }
  walkAst(fn.body, (node) => {
    if (node instanceof VariableDeclNode && node.typeDesc?.name === "int64_t") {
      node.typeDesc = word;
    }
    if (node instanceof VarRefExpr && node.typeInfo?.name === "int64_t") {
      node.typeInfo = word;
    }
    if (
      node instanceof BinaryExpr && !isBooleanShaped(node) &&
      !node.typeInfo?.isPointer
    ) {
      node.typeInfo = word;
      node.wrapsInteger = true;
    }
    if (
      node instanceof CallExpr && !node.typeInfo?.isPointer &&
      node.typeInfo?.name !== "void" && !node.callKind?.startsWith("rust-")
    ) {
      node.typeInfo = word;
      node.parameterTypes ??= node.args.map((arg) =>
        arg.typeInfo?.isPointer ? arg.typeInfo : word
      );
    }
  });
}

type Bits = Map<number, number>;

/** Prove a full little-endian byte assembly before replacing it with a load. */
export function recoverBpfUnalignedLoads(fn: FunctionNode): void {
  walkAst(fn.body, (node, parent, key) => {
    if (
      !(node instanceof BinaryExpr) || node.op !== "|" || !parent ||
      key === undefined
    ) return;
    let base: VarRefExpr | undefined;
    const integer = (expr: ExprNode): bigint | undefined => {
      if (
        !(expr instanceof ConstExpr) ||
        !["number", "bigint"].includes(typeof expr.value)
      ) return undefined;
      try {
        return BigInt(expr.value);
      } catch {
        return undefined;
      }
    };
    const bits = (expr: ExprNode): Bits | undefined => {
      let pointer: ExprNode | undefined, offset = 0;
      if (expr instanceof MemExpr && expr.typeInfo?.size === 8) {
        pointer = expr.expr;
      } else if (expr instanceof ArrayAccessExpr && expr.typeInfo?.size === 8) {
        const index = integer(expr.index);
        if (index === undefined || index < 0n || index > 7n) return undefined;
        pointer = expr.array;
        offset = Number(index);
      }
      if (pointer) {
        if (
          !(pointer instanceof VarRefExpr) || base && base.name !== pointer.name
        ) return undefined;
        base = pointer;
        return new Map(
          Array.from({ length: 8 }, (_, bit) => [bit, offset * 8 + bit]),
        );
      }
      if (!(expr instanceof BinaryExpr)) return undefined;
      if (expr.op === "<<") {
        const shift = integer(expr.right), source = bits(expr.left);
        if (shift === undefined || shift < 0n || shift >= 64n || !source) {
          return undefined;
        }
        return new Map(
          [...source].map(([bit, value]) =>
            [bit + Number(shift), value] as [number, number]
          ).filter(([bit]) => bit < 64),
        );
      }
      if (expr.op === "&") {
        const left = integer(expr.left), right = integer(expr.right);
        const mask = left ?? right;
        const source = left !== undefined
          ? bits(expr.right)
          : right !== undefined
          ? bits(expr.left)
          : undefined;
        return mask === undefined || !source ? undefined : new Map(
          [...source].filter(([bit]) => (mask & (1n << BigInt(bit))) !== 0n),
        );
      }
      if (expr.op === "|") {
        const left = bits(expr.left), right = bits(expr.right);
        if (!left || !right) return undefined;
        for (const [bit, value] of right) {
          if (left.has(bit) && left.get(bit) !== value) return undefined;
          left.set(bit, value);
        }
        return left;
      }
      return undefined;
    };
    const assembled = bits(node);
    if (
      !base || assembled?.size !== 64 ||
      [...assembled].some(([bit, value]) => bit !== value)
    ) return;
    const type = TypeInfo.integer(64, false);
    const pointerType = new TypeInfo("const uint64_t *", 64, true);
    const load = new CallExpr(node.addrRange, "core::ptr::read_unaligned", [
      new CastExpr(node.addrRange, pointerType, base),
    ], type);
    load.callKind = "rust-unsafe-intrinsic";
    const fromLe = new CallExpr(node.addrRange, "u64::from_le", [load], type);
    fromLe.callKind = "rust-intrinsic";
    Reflect.set(parent, key, fromLe);
  });
}

/** Branch encodings carry signedness and word width that flag expressions lose. */
export function liftBpfBranch(
  op: Pick<InstructionInfo, "type" | "bytes" | "jump">,
): ConditionalEffectExpression | undefined {
  if (
    op.type !== "cjmp" || typeof op.bytes !== "string" ||
    !/^[0-9a-f]{16}$/i.test(op.bytes) || op.jump === undefined ||
    !Number.isSafeInteger(op.jump)
  ) return undefined;
  const bytes = op.bytes.match(/../g)!.map((b) => parseInt(b, 16));
  const code = bytes[0], instructionClass = code & 7;
  if (instructionClass !== 5 && instructionClass !== 6) return undefined;
  const operation = code & 0xf0;
  const operators: Record<number, string> = {
    0x10: "==",
    0x20: ">",
    0x30: ">=",
    0x40: "&",
    0x50: "!=",
    0x60: ">",
    0x70: ">=",
    0xa0: "<",
    0xb0: "<=",
    0xc0: "<",
    0xd0: "<=",
  };
  const operator = operators[operation];
  const dst = bytes[1] & 15, src = bytes[1] >> 4;
  if (!operator || dst > 10 || src > 10) return undefined;
  const width = instructionClass === 6 ? 32 : 64;
  const signed = [0x60, 0x70, 0xc0, 0xd0].includes(operation);
  const convert = (expr: IRExpression) =>
    new ConversionExpression(`${signed ? "int" : "uint"}${width}_t`, expr);
  const left = convert(new RegisterExpression(new IRRegister(`r${dst}`, 64)));
  const immediate = BigInt(
    bytes[4] | bytes[5] << 8 | bytes[6] << 16 | bytes[7] << 24,
  );
  const right = convert(
    code & 8
      ? new RegisterExpression(new IRRegister(`r${src}`, 64))
      : new ConstantExpression(new IRConstant(immediate, 64)),
  );
  let condition: IRExpression = new BinaryOpExpression(operator, left, right);
  if (operation === 0x40) {
    condition = new BinaryOpExpression(
      "!=",
      condition,
      new ConstantExpression(new IRConstant(0, 64)),
    );
  }
  return new ConditionalEffectExpression(condition, [
    new AssignExpression(
      new RegisterExpression(new IRRegister("pc", 64)),
      new ConstantExpression(new IRConstant(op.jump, 64)),
    ),
  ]);
}
