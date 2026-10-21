// Dalvik bytecode semantics.
//
// radare2 decodes DEX instructions and provides ESIL for most of them, but
// several Dalvik facts have no machine-level spelling: object allocation,
// string and class constants, `instance-of`, field access by descriptor, and
// 64-bit values split across register pairs. This module parses the decoded
// instruction text into a typed description, rebuilds clean IR for the cases
// where ESIL misleads dataflow, and lowers the resulting opaque values into
// the language-neutral AST used by the Java and Kotlin renderers.

import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRRegister,
  OpaqueValueExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { type DalvikOp } from "./DalvikParser.ts";
import {
  type DalvikScalarType,
  dalvikTypeInfo,
  decodeDalvikDouble,
  decodeDalvikFloat,
  fieldKey,
  primitiveDescriptor,
} from "./DalvikTypes.ts";

export { parseDalvikOp } from "./DalvikParser.ts";
export type {
  DalvikFieldRef,
  DalvikOp,
  DalvikRegister,
} from "./DalvikParser.ts";
export {
  dalvikOpaqueToAst,
  dalvikStoreTarget,
  decodeFillArrayData,
  readFillArrayData,
} from "./DalvikAst.ts";
export type { DalvikAstContext } from "./DalvikAst.ts";
export {
  dalvikResultDescriptor,
  dalvikTypeInfo,
  fieldKey,
  inferDalvikConstantType,
  parseFieldKey,
} from "./DalvikTypes.ts";
export type { DalvikScalarType } from "./DalvikTypes.ts";

// -----------------------------------------------------------------------------
//  IR reconstruction
// -----------------------------------------------------------------------------

function reg(
  name: string,
  width: 32 | 64 = 32,
  type?: TypeInfo,
): RegisterExpression {
  return new RegisterExpression(new IRRegister(name, width, type));
}

function constant(
  value: number | bigint,
  width: 32 | 64 = 32,
): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, width));
}

function opaque(
  tag: string,
  descriptor: string,
  operands: string[] = [],
  payload?: number,
): OpaqueValueExpression {
  return new OpaqueValueExpression(
    tag,
    descriptor,
    operands.map((name) => reg(name)),
    payload,
  );
}

function assign(
  name: string,
  value: IRExpression,
  width: 32 | 64 = 32,
  type?: TypeInfo,
): AssignExpression {
  return new AssignExpression(reg(name, width, type), value);
}

/**
 * Replacement IR for Dalvik instructions whose ESIL misleads dataflow. Wide
 * values live in the low register of their pair; reference producers become
 * opaque values; stores become opaque effects with their inputs as operands.
 * `undefined` keeps radare2's ESIL, which is accurate for the remaining ops.
 * `constantType` is the inferred scalar type of a constant's register.
 */
export function liftDalvikOp(
  op: DalvikOp,
  resultRegister = "result",
  constantType?: DalvikScalarType,
): IRExpression | undefined {
  switch (op.kind) {
    case "const": {
      if (constantType !== "float") return undefined;
      const type = new TypeInfo("float", 32, false);
      return new AssignExpression(
        reg(op.dst, 32, type),
        new ConstantExpression(
          new IRConstant(decodeDalvikFloat(op.value), 32, type),
        ),
      );
    }
    case "const-wide": {
      if (constantType === "double") {
        const type = new TypeInfo("double", 64, false);
        return new AssignExpression(
          reg(op.dst, 64, type),
          new ConstantExpression(
            new IRConstant(decodeDalvikDouble(op.value), 64, type),
          ),
        );
      }
      const type = new TypeInfo("long", 64, false);
      const value = BigInt.asIntN(64, op.value);
      const narrow = value >= BigInt(Number.MIN_SAFE_INTEGER) &&
        value <= BigInt(Number.MAX_SAFE_INTEGER);
      return new AssignExpression(
        reg(op.dst, 64, type),
        new ConstantExpression(
          new IRConstant(narrow ? Number(value) : value, 64, type),
        ),
      );
    }
    case "binary": {
      const type = op.floating
        ? new TypeInfo(op.width === 64 ? "double" : "float", op.width, false)
        : undefined;
      const left = op.left.startsWith("#")
        ? constant(Number(op.left.slice(1)), op.width)
        : reg(op.left, op.width, type);
      const right = typeof op.right === "number"
        ? constant(op.right, op.width)
        : reg(op.right, op.width, type);
      return new AssignExpression(
        reg(op.dst, op.width, type),
        new BinaryOpExpression(op.op, left, right),
      );
    }
    case "unary":
      return new AssignExpression(
        reg(op.dst, op.width),
        new UnaryOpExpression(op.op, reg(op.src, op.width)),
      );
    case "convert": {
      const width: 32 | 64 = op.to === "long" || op.to === "double" ? 64 : 32;
      return new AssignExpression(
        reg(op.dst, width, dalvikTypeInfo(primitiveDescriptor(op.to))),
        opaque("convert", op.to, [op.src]),
      );
    }
    case "cmp":
      return new AssignExpression(
        reg(op.dst),
        opaque(
          "cmp",
          `${op.type}:${op.bias > 0 ? "g" : "l"}`,
          [op.left, op.right],
        ),
      );
    case "move":
      return op.wide
        ? new AssignExpression(reg(op.dst, 64), reg(op.src, 64))
        : undefined;
    case "move-result":
      return op.wide
        ? new AssignExpression(reg(op.dst, 64), reg(resultRegister, 64))
        : undefined;
    case "new-instance":
      return assign(op.dst, opaque("new-instance", op.type));
    case "new-array":
      return assign(op.dst, opaque("new-array", op.type, [op.size]));
    case "filled-new-array":
      return assign(
        resultRegister,
        opaque("filled-new-array", op.type, op.regs),
      );
    case "fill-array-data":
      return assign(
        op.array,
        opaque("fill-array-data", "", [op.array], op.payload),
      );
    case "const-string":
      return assign(op.dst, opaque("const-string", "", [], op.ptr));
    case "const-class":
      return assign(op.dst, opaque("const-class", op.type));
    case "instance-of":
      return assign(op.dst, opaque("instance-of", op.type, [op.src]));
    case "array-length":
      return assign(op.dst, opaque("array-length", "", [op.array]));
    case "aget":
      return assign(
        op.value,
        opaque("aget", op.element || "", [op.array, op.index]),
        op.element === "wide" ? 64 : 32,
      );
    case "aput":
      return opaque("aput", op.element || "", [op.value, op.array, op.index]);
    case "iget":
      return assign(
        op.value,
        opaque("iget", fieldKey(op.field), [op.object]),
        op.field.descriptor === "J" || op.field.descriptor === "D" ? 64 : 32,
      );
    case "iput":
      return opaque("iput", fieldKey(op.field), [op.value, op.object]);
    case "sget":
      return assign(
        op.value,
        opaque("sget", fieldKey(op.field)),
        op.field.descriptor === "J" || op.field.descriptor === "D" ? 64 : 32,
      );
    case "sput":
      return opaque("sput", fieldKey(op.field), [op.value]);
    case "throw":
      return opaque("throw", "", [op.value]);
    case "check-cast":
      // The verifier-level cast keeps the register; only its type changes.
      return assign(
        op.reg,
        opaque("check-cast", op.type, [op.reg]),
        32,
        dalvikTypeInfo(op.type),
      );
    default:
      return undefined;
  }
}

/** Register a Dalvik store reads as its stored value, for typing. */
export function isDalvikStore(
  expr: IRExpression,
): expr is OpaqueValueExpression {
  return expr instanceof OpaqueValueExpression &&
    (expr.tag === "aput" || expr.tag === "iput" || expr.tag === "sput");
}
