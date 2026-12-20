import {
  AbiProjectionExpr,
  ArrayAccessExpr,
  BinaryExpr,
  CallExpr,
  CastExpr,
  CompositeExpr,
  ConstExpr,
  ExprNode,
  MemberAccessExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { BinaryOperator, TypeKind } from "../ir/IRTypes.ts";
import { GoKind, type GoSignature, type GoType } from "./GoMetadata.ts";
import { goScalarType } from "./GoTypes.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { goStringValue } from "./GoRuntime.ts";

export interface GoSlot {
  type: GoType;
  offset: number;
  path: string[];
  word?: number;
}
const uintptr: GoType = { name: "uintptr", size: 8, kind: GoKind.Uintptr };

function representation(kind: GoKind) {
  switch (kind) {
    case GoKind.Interface:
      return "interface";
    case GoKind.Slice:
      return "slice";
    case GoKind.String:
      return "string";
  }
}

/** ABIInternal recursively assigns structs, strings, slices and interfaces to words. */
export function goSlots(
  type: GoType,
  path: string[] = [],
  offset = 0,
  seen = new Set<GoType>(),
): GoSlot[] | undefined {
  if (
    seen.has(type) || !Number.isSafeInteger(type.size) || type.size < 0 ||
    type.size > 1024
  ) return undefined;
  if (!type.size) {
    return [GoKind.Struct, GoKind.Array].includes(type.kind) ? [] : undefined;
  }
  if (type.kind === GoKind.Chan || type.kind === GoKind.Map) {
    return type.size === 8 ? [{ type, path, offset }] : undefined;
  }
  if (representation(type.kind)) {
    const words = type.kind === GoKind.Slice ? 3 : 2;
    if (type.size !== words * 8) return undefined;
    return Array.from(
      { length: words },
      (_, word) => ({ type: uintptr, offset: offset + word * 8, path, word }),
    );
  }
  if (type.kind === GoKind.Struct) {
    if (!type.fields) return undefined;
    const slots: GoSlot[] = [];
    const next = new Set([...seen, type]);
    for (const field of type.fields) {
      if (
        !Number.isSafeInteger(field.offset) || field.offset < 0 ||
        field.offset + field.type.size > type.size
      ) return undefined;
      const values = goSlots(
        field.type,
        [...path, field.name],
        offset + field.offset,
        next,
      );
      if (!values) return undefined;
      slots.push(...values);
    }
    return slots;
  }
  if (type.kind === GoKind.Array) {
    if (!type.element || type.size !== type.element.size) return undefined;
    return goSlots(
      type.element,
      [...path, "0"],
      offset,
      new Set([...seen, type]),
    );
  }
  // FP banks, complex values and split 64-bit scalars on 32-bit targets need another allocator.
  if (
    type.size > 8 ||
    !(type.kind >= GoKind.Bool && type.kind <= GoKind.Uintptr ||
      type.kind === GoKind.Pointer || type.kind === GoKind.UnsafePointer)
  ) return undefined;
  return [{ type, path, offset }];
}

export function goRegisterLayout(
  signature: GoSignature,
  count: number,
): boolean {
  const fits = (types: GoType[]) => {
    let used = 0;
    for (const type of types) {
      const slots = goSlots(type);
      if (!slots) return false;
      used += slots.length;
    }
    return used <= count;
  };
  return fits(signature.parameters.map((p) => p.type)) &&
    fits(signature.results);
}

export function goTypeInfo(type: GoType): TypeInfo {
  if (
    type.name.startsWith("go.shape.") && type.kind >= GoKind.Int &&
    type.kind <= GoKind.Uintptr
  ) {
    return TypeInfo.integer(type.size * 8, type.kind < GoKind.Uint);
  }
  if (type.kind === GoKind.Pointer) return new TypeInfo(type.name, 64, true);
  return goScalarType(type.name) ?? new TypeInfo(type.name, type.size * 8);
}

export function goIsAggregate(type: GoType): boolean {
  return [
    GoKind.Struct,
    GoKind.Array,
    GoKind.String,
    GoKind.Slice,
    GoKind.Interface,
  ]
    .includes(type.kind);
}

export function goHasAggregate(signature: GoSignature): boolean {
  return !signature.name.includes("[go.shape.") &&
    (signature.results.length > 1 ||
      [...signature.parameters.map((p) => p.type), ...signature.results].some(
        goIsAggregate,
      ));
}

export function goValueWords(value: ExprNode, type: GoType): ExprNode[] {
  if (!type.size) return [];
  if (
    type.kind === GoKind.Array && type.element &&
    type.size === type.element.size
  ) {
    return goValueWords(
      new ArrayAccessExpr(
        value.addrRange,
        value,
        new ConstExpr(value.addrRange, 0),
        goTypeInfo(type.element),
      ),
      type.element,
    );
  }
  if (type.kind === GoKind.Struct && type.fields) {
    return type.fields.flatMap((field) =>
      goValueWords(
        new MemberAccessExpr(
          value.addrRange,
          value,
          field.name,
          goTypeInfo(field.type),
        ),
        field.type,
      )
    );
  }
  const shape = representation(type.kind);
  if (shape) {
    return Array.from(
      { length: type.kind === GoKind.Slice ? 3 : 2 },
      (_, word) =>
        new AbiProjectionExpr(
          value.addrRange,
          value,
          word,
          type.name,
          TypeInfo.integer(64, false),
          shape,
        ),
    );
  }
  return [value];
}

function projections(
  words: readonly ExprNode[],
  type: GoType,
): ExprNode | undefined {
  const first = words[0];
  if (!(first instanceof AbiProjectionExpr) || first.word !== 0) {
    return undefined;
  }
  // goValueWords shares one source node across the entire decomposition.
  const shape = representation(type.kind);
  return shape &&
      words.every((word, i) =>
        word instanceof AbiProjectionExpr && word.word === i &&
        word.sourceType === type.name && word.representation === shape &&
        word.value === first.value
      )
    ? first.value
    : undefined;
}

/** Reassemble a source value only from its complete, ordered ABI layout. */
export function goAggregate(
  type: GoType,
  words: readonly ExprNode[],
  r2: Pick<Radare2Interface, "getGoTypeAt" | "readBytes" | "readReadOnlyBytes">,
): ExprNode | undefined {
  const slots = goSlots(type);
  if (!slots || slots.length !== words.length) return undefined;
  const range: [number, number] = words[0]?.addrRange ?? [0, 0];
  const original = projections(words, type);
  if (original) return original;
  const zero = words.every((w) => w instanceof ConstExpr && w.value === 0);
  if (type.kind === GoKind.String) {
    const value = goStringValue(words[0], words[1], r2);
    return value && type.name !== "string"
      ? new CastExpr(
        range,
        { ...goTypeInfo(type), kind: TypeKind.Primitive },
        value,
      )
      : value;
  }
  if (type.kind === GoKind.Interface) {
    if (words[0] instanceof ConstExpr && words[0].value === 0) {
      return new ConstExpr(range, 0, goTypeInfo(type));
    }
    // A boxed concrete value already has its source type; the itab proves error compatibility.
    if (words[0] instanceof ConstExpr && typeof words[0].value === "number") {
      const bytes = r2.readBytes?.(words[0].value + 8, 8);
      const addr = bytes?.reduce((n, b, i) => n + b * 2 ** (8 * i), 0);
      const concrete = addr === undefined ? undefined : r2.getGoTypeAt?.(addr);
      const value = words[1] instanceof AbiProjectionExpr &&
          words[1].representation === "box"
        ? words[1].value
        : words[1];
      if (concrete && value.typeInfo?.name === concrete.name) return value;
      if (concrete?.kind === GoKind.Pointer) {
        return new CastExpr(range, {
          ...goTypeInfo(concrete),
          kind: TypeKind.Pointer,
        }, words[1]);
      }
      if (
        concrete && words[1] instanceof ConstExpr &&
        typeof words[1].value === "number"
      ) {
        const slots = goSlots(concrete),
          bytes = r2.readReadOnlyBytes?.(words[1].value, concrete.size);
        if (slots && bytes?.length === concrete.size) {
          const values = slots.map((slot) => {
            let value = 0n;
            for (let i = 0; i < slot.type.size; i++) {
              value |= BigInt(bytes[slot.offset + i]) << BigInt(i * 8);
            }
            return new ConstExpr(
              range,
              Number.isSafeInteger(Number(value)) ? Number(value) : value,
              goTypeInfo(slot.type),
            );
          });
          const value = goAggregate(concrete, values, r2);
          if (value) return value;
        }
      }
    }
    return new CompositeExpr(
      range,
      goTypeInfo(type),
      words.map((value) => ({ value })),
      true,
    );
  }
  if (type.kind === GoKind.Slice) {
    if (zero) return new ConstExpr(range, 0, goTypeInfo(type));
    const element = type.element?.name ?? "byte";
    const pointer = new CastExpr(range, {
      kind: TypeKind.Pointer,
      name: "*" + element,
    }, words[0]);
    const slice = new CallExpr(
      range,
      "unsafe.Slice",
      [pointer, words[2]],
      goTypeInfo(type),
    );
    // Slice length and capacity remain distinct; do not discard spare capacity.
    return new CallExpr(
      range,
      "__go_reslice",
      [slice, words[1]],
      goTypeInfo(type),
    );
  }
  if (type.kind === GoKind.Struct && type.fields) {
    if (zero) return new CompositeExpr(range, goTypeInfo(type), []);
    const fields: Array<{ name: string; value: ExprNode }> = [];
    let index = 0;
    for (const field of type.fields) {
      const count = goSlots(field.type)?.length;
      if (count === undefined) return undefined;
      const value = goAggregate(
        field.type,
        words.slice(index, index + count),
        r2,
      );
      if (!value) return undefined;
      fields.push({ name: field.name, value });
      index += count;
    }
    const first = fields[0]?.value;
    if (
      first instanceof MemberAccessExpr &&
      fields.every((f) =>
        f.value instanceof MemberAccessExpr && f.value.member === f.name &&
        f.value.object === first.object
      )
    ) return first.object;
    return new CompositeExpr(range, goTypeInfo(type), fields);
  }
  if (type.kind === GoKind.Array && type.element) {
    if (!type.size) return new CompositeExpr(range, goTypeInfo(type), []);
    if (
      words[0] instanceof ArrayAccessExpr &&
      words[0].index instanceof ConstExpr && words[0].index.value === 0
    ) return words[0].array;
    const value = goAggregate(type.element, words, r2);
    return value
      ? new CompositeExpr(range, goTypeInfo(type), [{ value }])
      : undefined;
  }
  if (words.length !== 1) return undefined;
  if (type.kind === GoKind.Bool) {
    if (words[0] instanceof ConstExpr) {
      return new ConstExpr(range, words[0].value, TypeInfo.boolean());
    }
    return new BinaryExpr(
      range,
      BinaryOperator.Ne,
      words[0],
      new ConstExpr(range, 0),
      TypeInfo.boolean(),
    );
  }
  if (words[0] instanceof ConstExpr && typeof words[0].value !== "string") {
    const integer = exactInteger(words[0].value);
    if (
      integer !== undefined && type.kind >= GoKind.Int &&
      type.kind <= GoKind.Uintptr
    ) {
      const value = type.kind <= GoKind.Int64
        ? BigInt.asIntN(type.size * 8, integer)
        : BigInt.asUintN(type.size * 8, integer);
      const literal = new ConstExpr(
        range,
        Number.isSafeInteger(Number(value)) ? Number(value) : value,
        goTypeInfo(type),
      );
      return goScalarType(type.name) ? literal : new CastExpr(
        range,
        { ...goTypeInfo(type), kind: TypeKind.Primitive },
        literal,
      );
    }
    return new ConstExpr(range, words[0].value, goTypeInfo(type));
  }
  if (words[0].typeInfo?.name === goTypeInfo(type).name) return words[0];
  return new CastExpr(range, {
    ...goTypeInfo(type),
    kind: type.kind === GoKind.Pointer ? TypeKind.Pointer : TypeKind.Primitive,
  }, words[0]);
}
