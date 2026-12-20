import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { childStatementLists } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";
import { CTypeShape, parseCTypeShape } from "../types/CTypeParser.ts";

interface Write {
  index: number;
  base: VarRefExpr;
  offset: number;
  bytes: number[];
  memset: boolean;
}

/** Combine ordinary constant initialization without filling unwritten gaps. */
export class MemoryInitializationPass {
  constructor(
    private pointerBits: number,
    private byteOrder?: "little" | "big",
  ) {}

  apply(fn: FunctionNode): void {
    const pointers = new Set<string>();
    for (const parameter of fn.signature.parameters) {
      if (
        /\*/.test(parameter.type.name) &&
        !/\bvolatile\b/.test(parameter.type.name)
      ) {
        pointers.add(parameter.name);
      }
    }
    this.rewrite(fn.body, pointers);
  }

  private rewrite(block: BlockNode, pointers: Set<string>): void {
    const values = new Map<string, bigint>();
    const types = new Map<string, CTypeShape | undefined>();
    const aliases = new Map<string, { base: VarRefExpr; offset: number }>();
    const result: AstNode[] = [];
    let region: AstNode[] = [], writes: Write[] = [];
    const flush = () => {
      result.push(...this.combine(region, writes));
      region = [];
      writes = [];
    };
    const value = (node: AstNode | undefined): bigint | undefined => {
      if (
        node instanceof ConstExpr && typeof node.value === "number" &&
        Number.isSafeInteger(node.value)
      ) return BigInt(node.value);
      if (node instanceof VarRefExpr) return values.get(node.name);
      // A narrowing or floating-point cast can change the value. Leave such
      // expressions to the ordinary simplifier instead of discarding the cast.
      return undefined;
    };
    const address = (node: ExprNode) => {
      const found = constantByteAddress(node, this.pointerBits);
      if (!found) return undefined;
      const old = aliases.get(found.base.name);
      const resolved = old
        ? { base: old.base, offset: old.offset + found.offset }
        : found;
      return pointers.has(resolved.base.name) ? resolved : undefined;
    };
    for (const statement of block.statements) {
      let write: Write | undefined;
      if (
        statement instanceof AssignmentNode &&
        statement.target instanceof MemExpr &&
        !statement.target.hardwareRegister &&
        !/volatile/.test(statement.target.typeInfo?.name || "")
      ) {
        const location = address(statement.target.expr);
        const integer = value(statement.value);
        const bits = Number((statement.target.typeInfo as any)?.size);
        const type = parseCTypeShape(statement.target.typeInfo?.name);
        if (
          location && integer !== undefined && !type?.pointerDepth &&
          ["integer", "character"].includes(type?.scalar?.category || "") &&
          [8, 16, 32, 64].includes(bits)
        ) {
          const unsigned = BigInt.asUintN(bits, integer);
          let bytes = Array.from(
            { length: bits / 8 },
            (_, i) => Number((unsigned >> BigInt(i * 8)) & 255n),
          );
          if (this.byteOrder === "big") bytes = bytes.reverse();
          if (this.byteOrder || bytes.every((byte) => byte === bytes[0])) {
            write = { index: region.length, ...location, bytes, memset: false };
          }
        }
      }
      const call =
        statement instanceof ExprStmtNode && statement.expr instanceof CallExpr
          ? statement.expr
          : undefined;
      if (
        call && !call.callee &&
        /^(?:(?:sym\.)?imp\.)?memset$/.test(call.func) && call.args.length === 3
      ) {
        const location = address(call.args[0]);
        const fill = value(call.args[1]), count = value(call.args[2]);
        if (
          location && fill !== undefined && count !== undefined && count > 0n &&
          count <= 65536n
        ) {
          write = {
            index: region.length,
            ...location,
            bytes: Array(Number(count)).fill(Number(BigInt.asUintN(8, fill))),
            memset: true,
          };
        }
      }
      if (
        write && write.offset >= 0 &&
        Number.isSafeInteger(write.offset + write.bytes.length)
      ) {
        if (writes.length && writes[0].base.name !== write.base.name) {
          flush();
          write.index = 0;
        }
        region.push(statement);
        writes.push(write);
        continue;
      }
      const name = statement instanceof VariableDeclNode
        ? statement.name
        : statement instanceof AssignmentNode &&
            statement.target instanceof VarRefExpr
        ? statement.target.name
        : undefined;
      const source = statement instanceof VariableDeclNode
        ? statement.initializer
        : statement instanceof AssignmentNode
        ? statement.value
        : undefined;
      if (name && (!source || this.pure(source))) {
        if (statement instanceof VariableDeclNode) {
          types.set(name, parseCTypeShape(statement.typeInfo.name));
        }
        if (writes.some((store) => store.base.name === name)) flush();
        for (const [alias, location] of aliases) {
          if (location.base.name === name) aliases.delete(alias);
        }
        const integer = value(source);
        const shape = types.get(name), declared = shape?.scalar;
        const fitsDeclaration = declared && !shape?.pointerDepth &&
          ["integer", "character"].includes(declared.category) &&
          integer !== undefined &&
          (declared.unsigned
              ? BigInt.asUintN(declared.bits, integer)
              : BigInt.asIntN(declared.bits, integer)) === integer;
        if (integer !== undefined && fitsDeclaration) values.set(name, integer);
        else values.delete(name);
        const location = source instanceof ExprNode
          ? address(source)
          : undefined;
        if (location && location.base.name !== name) {
          aliases.set(name, location);
        } else aliases.delete(name);
        region.push(statement);
        continue;
      }
      flush();
      for (const statements of childStatementLists(statement)) {
        const nested = new BlockNode(statement.addrRange, statements);
        this.rewrite(nested, pointers);
        statements.splice(0, statements.length, ...nested.statements);
      }
      result.push(statement);
      values.clear();
      aliases.clear();
    }
    flush();
    block.statements = result;
  }

  private pure(node: AstNode): boolean {
    if (node instanceof ConstExpr || node instanceof VarRefExpr) return true;
    if (node instanceof CastExpr) return this.pure(node.expr);
    if (node instanceof UnaryExpr) {
      return ["&", "~", "!", "-"].includes(node.op) && this.pure(node.operand);
    }
    return node instanceof BinaryExpr &&
      ["+", "-", "&", "|", "^"].includes(node.op) && this.pure(node.left) &&
      this.pure(node.right);
  }

  private combine(statements: AstNode[], writes: Write[]): AstNode[] {
    if (writes.length < 2) return statements;
    const bytes = new Map<number, number>();
    for (const write of writes) {
      for (let i = 0; i < write.bytes.length; i++) {
        bytes.set(write.offset + i, write.bytes[i]);
      }
    }
    const offsets = [...bytes.keys()].sort((a, b) => a - b);
    const replacements = new Map<number, AstNode[]>(),
      removed = new Set<number>();
    for (let start = 0; start < offsets.length;) {
      let end = start + 1;
      while (end < offsets.length && offsets[end] === offsets[end - 1] + 1) {
        end++;
      }
      const low = offsets[start], high = offsets[end - 1] + 1;
      const stores = writes.filter((write) =>
        write.offset >= low && write.offset + write.bytes.length <= high
      );
      if (
        high - low >= 8 &&
        (stores.length >= 3 ||
          stores.filter((store) => store.memset).length >= 2)
      ) {
        const counts = new Map<number, number>();
        for (let offset = low; offset < high; offset++) {
          const byte = bytes.get(offset)!;
          counts.set(byte, (counts.get(byte) ?? 0) + 1);
        }
        const fill = [...counts].sort((a, b) =>
          b[1] - a[1] || a[0] - b[0]
        )[0][0];
        const range = statements[stores[0].index].addrRange;
        const base = stores[0].base;
        const pointer = (offset: number): ExprNode =>
          new BinaryExpr(
            range,
            BinaryOperator.Add,
            new CastExpr(
              range,
              new TypeInfo("uint8_t *", this.pointerBits, true) as any,
              base,
            ),
            new ConstExpr(range, offset),
          );
        const generated: AstNode[] = [
          new ExprStmtNode(
            range,
            new CallExpr(range, "memset", [
              pointer(low),
              new ConstExpr(range, fill),
              new ConstExpr(range, high - low),
            ]),
          ),
        ];
        for (let offset = low; offset < high;) {
          if (bytes.get(offset) === fill) {
            offset++;
            continue;
          }
          let length = 1;
          while (
            offset + length < high &&
            bytes.get(offset + length) === bytes.get(offset)
          ) length++;
          const width = [4, 2, 1].find((width) =>
            width <= length && offset % width === 0 &&
            (width === 1 || stores.some((store) =>
              !store.memset &&
              store.offset <= offset &&
              offset + width <= store.offset + store.bytes.length
            ))
          )!;
          const byte = BigInt(bytes.get(offset)!);
          let integer = 0n;
          for (let i = 0; i < width; i++) integer = (integer << 8n) | byte;
          const type = TypeInfo.integer(width * 8, false);
          generated.push(
            new AssignmentNode(
              range,
              new MemExpr(range, pointer(offset), type),
              new ConstExpr(range, Number(integer), type),
            ),
          );
          offset += width;
        }
        if (generated.length < stores.length) {
          replacements.set(stores[0].index, generated);
          for (const store of stores) removed.add(store.index);
        }
      }
      start = end;
    }
    return statements.flatMap((statement, index) =>
      replacements.get(index) ?? (removed.has(index) ? [] : [statement])
    );
  }
}
