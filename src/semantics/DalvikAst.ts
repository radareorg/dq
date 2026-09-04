import {
  AddrRange,
  ArrayAccessExpr,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  MemberAccessExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  IRExpression,
  OpaqueValueExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { javaSourceType } from "./JavaTypes.ts";
import { type DalvikFieldRef } from "./DalvikParser.ts";
import {
  annotateDalvikType as annotate,
  decodeDalvikDouble,
  decodeDalvikFloat,
  elementDescriptor,
  parseFieldKey,
  primitiveDescriptor,
} from "./DalvikTypes.ts";

export interface DalvikAstContext {
  range: AddrRange;
  mapOperand: (operand: IRExpression) => ExprNode;
  stringAt: (ptr: number) => string | undefined;
  readBytes?: (addr: number, length: number) => number[] | undefined;
  arrayTypeOf?: (register: string) => string | undefined;
}

/** Decode a `fill-array-data` payload: ident, width, size, little-endian data. */
export function decodeFillArrayData(
  bytes: number[],
  descriptor?: string,
): Array<number | bigint> | undefined {
  if (bytes.length < 8 || (bytes[0] | (bytes[1] << 8)) !== 0x0300) {
    return undefined;
  }
  const width = bytes[2] | (bytes[3] << 8);
  const size = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) |
    (bytes[7] << 24)) >>> 0;
  if (width <= 0 || width > 8 || bytes.length < 8 + size * width) {
    return undefined;
  }
  const element = (descriptor || "").replace(/^\[/, "");
  const signed = element !== "C" && element !== "Z";
  const bits = BigInt(width * 8);
  const values: Array<number | bigint> = [];
  for (let index = 0; index < size; index++) {
    let value = 0n;
    for (let byte = width - 1; byte >= 0; byte--) {
      value = (value << 8n) | BigInt(bytes[8 + index * width + byte]);
    }
    if (signed && value >= 1n << (bits - 1n)) value -= 1n << bits;
    if (element === "F" && width === 4) {
      values.push(decodeDalvikFloat(Number(value)));
    } else if (element === "D" && width === 8) {
      values.push(decodeDalvikDouble(value));
    } else values.push(width === 8 ? value : Number(value));
  }
  return values;
}

export function readFillArrayData(
  payload: number,
  descriptor: string | undefined,
  readBytes?: (addr: number, length: number) => number[] | undefined,
): Array<number | bigint> | undefined {
  const header = readBytes?.(payload, 8);
  if (!header || header.length < 8) return undefined;
  const width = header[2] | (header[3] << 8);
  const size = (header[4] | (header[5] << 8) | (header[6] << 16) |
    (header[7] << 24)) >>> 0;
  if (width <= 0 || width > 8 || size > 4096) return undefined;
  const full = readBytes?.(payload, 8 + width * size);
  return full ? decodeFillArrayData(full, descriptor) : undefined;
}

function allocation(
  range: AddrRange,
  name: string,
  descriptor: string,
  args: ExprNode[] = [],
  arrayLiteral = false,
): CallExpr {
  const call = new CallExpr(range, name, args);
  call.allocationType = descriptor;
  if (arrayLiteral) (call as any).arrayLiteral = true;
  return annotate(call, descriptor);
}

function fieldAccess(
  range: AddrRange,
  object: ExprNode | undefined,
  field: DalvikFieldRef,
): MemberAccessExpr {
  const owner = object ?? new VarRefExpr(range, javaSourceType(field.owner));
  if (!object) (owner as any).staticOwner = field.owner;
  const access = new MemberAccessExpr(range, owner, field.name);
  if (!object) (access as any).staticField = true;
  return annotate(access, field.descriptor);
}

/** Lower one opaque Dalvik value into the language-neutral AST. */
export function dalvikOpaqueToAst(
  expr: OpaqueValueExpression,
  ctx: DalvikAstContext,
): ExprNode {
  const { range } = ctx;
  const operand = (index: number): ExprNode =>
    ctx.mapOperand(expr.operands[index]);
  switch (expr.tag) {
    case "new-instance":
      return allocation(range, "__new_instance", expr.descriptor);
    case "new-array":
      return allocation(range, "__new_array", expr.descriptor, [operand(0)]);
    case "filled-new-array":
      return allocation(
        range,
        "__array_literal",
        expr.descriptor,
        expr.operands.map((_, index) => operand(index)),
        true,
      );
    case "fill-array-data": {
      const register = expr.operands[0] instanceof RegisterExpression
        ? expr.operands[0].register.name
        : undefined;
      const descriptor = register ? ctx.arrayTypeOf?.(register) : undefined;
      const values = expr.payload === undefined
        ? undefined
        : readFillArrayData(expr.payload, descriptor, ctx.readBytes);
      if (!values) {
        const call = new CallExpr(range, "__fill_array_data", [operand(0)]);
        return descriptor ? annotate(call, descriptor) : call;
      }
      const arrayDescriptor = descriptor || "[I";
      const element = arrayDescriptor.replace(/^\[/, "");
      return allocation(
        range,
        "__array_literal",
        arrayDescriptor,
        values.map((value) =>
          annotate(new ConstExpr(range, value as any), element)
        ),
        true,
      );
    }
    case "const-string": {
      const value = expr.payload === undefined
        ? undefined
        : ctx.stringAt(expr.payload);
      return value === undefined
        ? annotate(
          new CallExpr(range, "__const_string", [
            new ConstExpr(range, expr.payload ?? 0),
          ]),
          "Ljava/lang/String;",
        )
        : annotate(new ConstExpr(range, value), "Ljava/lang/String;");
    }
    case "const-class": {
      const literal = new ConstExpr(range, javaSourceType(expr.descriptor));
      literal.literalKind = "class";
      return annotate(literal, "Ljava/lang/Class;");
    }
    case "instance-of": {
      const type = new VarRefExpr(range, javaSourceType(expr.descriptor));
      (type as any).typeName = expr.descriptor;
      return annotate(
        new BinaryExpr(range, BinaryOperator.InstanceOf, operand(0), type),
        "Z",
      );
    }
    case "check-cast":
    case "convert": {
      const sourceType = expr.tag === "convert"
        ? expr.descriptor
        : javaSourceType(expr.descriptor);
      const resultType = expr.tag === "convert"
        ? primitiveDescriptor(expr.descriptor)
        : expr.descriptor;
      return annotate(
        new CastExpr(range, { name: sourceType } as any, operand(0)),
        resultType,
      );
    }
    case "cmp": {
      const call = new CallExpr(range, "__compare", [operand(0), operand(1)]);
      (call as any).compareType = expr.descriptor.split(":")[0];
      return annotate(call, "I");
    }
    case "array-length":
      return annotate(new MemberAccessExpr(range, operand(0), "length"), "I");
    case "aget": {
      const access = new ArrayAccessExpr(range, operand(0), operand(1));
      const descriptor = elementDescriptor(expr.descriptor);
      return descriptor ? annotate(access, descriptor) : access;
    }
    case "iget":
    case "sget": {
      const field = parseFieldKey(expr.descriptor);
      if (!field) {
        return new CallExpr(
          range,
          `__${expr.tag}`,
          expr.tag === "iget" ? [operand(0)] : [],
        );
      }
      return fieldAccess(
        range,
        expr.tag === "iget" ? operand(0) : undefined,
        field,
      );
    }
    default:
      return new CallExpr(
        range,
        `__dalvik_${expr.tag}`,
        expr.operands.map((_, index) => operand(index)),
      );
  }
}

/** Assignment target for an opaque Dalvik store (`aput`, `iput`, `sput`). */
export function dalvikStoreTarget(
  expr: OpaqueValueExpression,
  ctx: DalvikAstContext,
): { target: ExprNode; value: ExprNode; descriptor?: string } | undefined {
  const { range } = ctx;
  const operand = (index: number): ExprNode =>
    ctx.mapOperand(expr.operands[index]);
  if (expr.tag === "aput") {
    const target = new ArrayAccessExpr(range, operand(1), operand(2));
    const descriptor = elementDescriptor(expr.descriptor);
    if (descriptor) annotate(target, descriptor);
    return { target, value: operand(0), descriptor };
  }
  if (expr.tag !== "iput" && expr.tag !== "sput") return undefined;
  const field = parseFieldKey(expr.descriptor);
  return field
    ? {
      target: fieldAccess(
        range,
        expr.tag === "iput" ? operand(1) : undefined,
        field,
      ),
      value: operand(0),
      descriptor: field.descriptor,
    }
    : undefined;
}
