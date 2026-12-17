// Swift's generic Array operations use indirect results and a separate type
// and conformance argument. Track the values before generic liveness loses
// one half of a String or an x8 result. Unsupported consumers abort recovery.
import {
  type AddrRange,
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  CallExpr,
  CompositeExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  MemberAccessExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRInstruction, TypeInfo } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { type SwiftSymbolInfo, swiftSymbolInfo } from "./SwiftDemangler.ts";
import {
  swiftASCIILiteral,
  swiftStringLiteralValue,
} from "./SwiftLiteralGetter.ts";
import { swiftPrintArguments } from "./SwiftPrint.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";
import { coalesce } from "./SwiftCollectionFlow.ts";

export class Unsupported extends Error {}
export function requireValue(condition: unknown): asserts condition {
  if (!condition) throw new Unsupported();
}

const string = swiftStringTypeInfo();
const byte = new TypeInfo("UInt8", 8);
const int = new TypeInfo("Int", 64);
const bytes = new TypeInfo("[UInt8]", 64, false, true, undefined, byte);
const strings = new TypeInfo("[String]", 64, false, true, undefined, string);

export function stringPredicate(
  info?: SwiftSymbolInfo,
): info is SwiftSymbolInfo {
  return info?.kind === "function" && !info.owner && !info.throws &&
    !info.isAsync &&
    info.path.length === 2 && /^[a-zA-Z_]\w*$/.test(info.path[1]) &&
    !info.wrappers.length && info.params.length === 1 &&
    info.params[0] === "String" &&
    info.result === "Bool";
}

export function range(i: IRInstruction): AddrRange {
  return [i.addr, i.endAddr];
}

interface Half {
  part: 0 | 1;
  value: ExprNode;
}
export type Word =
  | bigint
  | ExprNode
  | Half
  | { stack: number }
  | { metadata: string }
  | { buffer: number }
  | { items: ExprNode[] }
  | { iterator: ExprNode }
  | { end: ExprNode }
  | { optional: ExprNode; fallback: Word; payload: Word }
  | undefined;

export function halves(value: ExprNode): [Half, Half] {
  return [{ part: 0, value }, { part: 1, value }];
}

export function isHalf(v: Word): v is Half {
  return typeof v === "object" && "part" in v;
}

export function integer(v: Word) {
  requireValue(typeof v === "bigint" && Number.isSafeInteger(Number(v)));
  return Number(v);
}

export function expression(v: Word, r: AddrRange) {
  return v instanceof ExprNode ? v : new ConstExpr(r, integer(v));
}

function metadata(v: Word) {
  return typeof v === "object" && "metadata" in v ? v.metadata : undefined;
}

function pair(lo: Word, hi: Word) {
  requireValue(
    isHalf(lo) && isHalf(hi) && lo.part === 0 && hi.part === 1 &&
      lo.value === hi.value,
  );
  return lo.value;
}

function literal(r: AddrRange, text: string | undefined) {
  requireValue(text !== undefined);
  return new ConstExpr(r, text, string);
}

function index(array: Word, i: Word, r: AddrRange) {
  requireValue(array instanceof ExprNode);
  const type = array.typeInfo?.name;
  requireValue(type === strings.name || type === bytes.name);
  return new ArrayAccessExpr(
    r,
    array,
    expression(i, r),
    type === strings.name ? string : byte,
  );
}

function count(array: Word, r: AddrRange) {
  requireValue(array instanceof ExprNode && array.typeInfo?.isArray);
  return new MemberAccessExpr(r, array, "count", int);
}

interface Cell {
  size: number;
  word: Word;
}
interface Storage {
  type: "Any" | "UInt8";
  count?: number;
  capacity?: number;
  fields: Map<number, Word>;
}

export class SwiftCollectionValues {
  regs = new Map<string, Word>([["sp", { stack: 0 }]]);
  stack = new Map<number, Cell>();
  buffers = new Map<number, Storage>();
  globals = new Map<number, Word>();
  partialGlobal?: { addr: number; lo: Word };
  private bindings = new Set<string>();
  // A readLine or user call must be consumed exactly once, in evaluation order.
  pending?: CallExpr;
  nil = new Map<ExprNode, boolean>();
  lowerBound?: ExprNode;
  checked = new Map<ExprNode, ExprNode>();
  constructor(
    readonly r2: Radare2Interface,
    readonly names = new Map<number, string>(),
  ) {}

  fork() {
    const next = new SwiftCollectionValues(this.r2, this.names);
    next.regs = new Map(this.regs);
    next.stack = new Map(this.stack);
    next.globals = new Map(this.globals);
    next.partialGlobal = this.partialGlobal;
    next.bindings = new Set(this.bindings);
    next.nil = new Map(this.nil);
    next.lowerBound = this.lowerBound;
    next.checked = new Map(this.checked);
    next.pending = this.pending;
    for (const [k, v] of this.buffers) {
      next.buffers.set(k, { ...v, fields: new Map(v.fields) });
    }
    return next;
  }

  private stringValue(lo: Word, hi: Word, r: AddrRange): ExprNode {
    if (typeof lo === "bigint" && typeof hi === "bigint") {
      return literal(r, swiftStringLiteralValue(lo, hi, this.r2));
    }
    if (
      typeof lo === "object" && "optional" in lo && typeof hi === "object" &&
      "optional" in hi
    ) {
      requireValue(
        lo.optional === hi.optional &&
          pair(lo.payload, hi.payload) === lo.optional,
      );
      return coalesce(
        lo.optional,
        this.stringValue(lo.fallback, hi.fallback, r),
      );
    }
    const value = pair(lo, hi);
    requireValue(
      value.typeInfo?.name === "String" ||
        value.typeInfo?.name === "String?" && this.nil.get(value) === false,
    );
    return value;
  }

  save(offset: number, word: Word, size = 8) {
    const sp = this.regs.get("sp");
    requireValue(
      typeof sp === "object" && "stack" in sp && offset >= sp.stack &&
        offset + size <= 0,
    );
    for (const [at, cell] of this.stack) {
      if (offset < at + cell.size && at < offset + size) this.stack.delete(at);
    }
    this.stack.set(offset, { word, size });
  }

  load(base: Word, offset: number, size: number, r: AddrRange): Word {
    if (typeof base === "bigint") {
      const addr = integer(base) + offset;
      if (size === 16) {
        const data = this.r2.readReadOnlyBytes?.(addr, 16);
        requireValue(data?.length === 16);
        return data.reduceRight((n, b) => (n << 8n) | BigInt(b), 0n);
      }
      requireValue(size === 8);
      if (this.globals.has(addr)) return this.globals.get(addr);
      const symbol = this.r2.getRelocNameAt?.(addr)?.replace(/^reloc\._?/, "");
      requireValue(symbol && symbol.startsWith("$s"));
      return { metadata: symbol };
    }
    requireValue(typeof base === "object");
    if ("stack" in base) {
      const cell = this.stack.get(base.stack + offset);
      requireValue(cell?.size === size);
      return cell.word;
    }
    if (offset === 16 && size === 8) return count(base, r);
    requireValue(offset >= 32 && base instanceof ExprNode);
    if (
      base.typeInfo?.name === strings.name && size === 8 && offset % 8 === 0
    ) {
      const i = Math.floor((offset - 32) / 16);
      const access = index(base, BigInt(i), r);
      return halves(access)[(offset / 8) % 2];
    }
    requireValue(base.typeInfo?.name === bytes.name && size === 1);
    return index(base, BigInt(offset - 32), r);
  }

  store(
    base: Word,
    offset: number,
    size: number,
    word: Word,
    r: AddrRange,
    out: AstNode[],
  ) {
    if (typeof base === "object" && "stack" in base) {
      return this.save(base.stack + offset, word, size);
    }
    if (typeof base === "object" && "buffer" in base) {
      const storage = this.buffers.get(base.buffer);
      requireValue(
        storage && !storage.fields.has(offset) && word !== undefined,
      );
      if (storage.type === "UInt8") {
        requireValue(
          size === 1 && offset >= 32 && offset < 32 + storage.count! &&
            typeof word === "bigint",
        );
        storage.fields.set(offset, BigInt.asUintN(8, word));
      } else if (offset === 16 && size === 16 && typeof word === "bigint") {
        requireValue(!storage.fields.has(24));
        storage.fields.set(16, BigInt.asUintN(64, word));
        storage.fields.set(24, word >> 64n);
      } else {
        requireValue(size === 8 && offset >= 16 && offset % 8 === 0);
        storage.fields.set(offset, word);
      }
      return;
    }
    // Top-level Swift let bindings have a typed global symbol. Do not
    // elide arbitrary writes, or infer a String from two adjacent stores.
    const addr = integer(base) + offset;
    requireValue(size === 8 && !this.globals.has(addr) && word !== undefined);
    if (!this.partialGlobal) {
      const raw = this.r2.getMangledName?.(addr);
      requireValue(raw?.endsWith("SSvp"));
      const info = swiftSymbolInfo(raw);
      requireValue(
        info?.kind === "variable" && info.path.length === 2 &&
          /^[a-zA-Z_]\w*$/.test(info.path[1]),
      );
      requireValue(!this.bindings.has(info.path[1]));
      this.bindings.add(info.path[1]);
      this.names.set(addr, info.path[1]);
      this.partialGlobal = { addr, lo: word };
      return;
    }
    requireValue(this.partialGlobal.addr === addr - 8);
    const name = this.names.get(addr - 8);
    requireValue(name);
    const { lo } = this.partialGlobal;
    this.partialGlobal = undefined;
    const value = this.stringValue(lo, word, r);
    const ref = new VarRefExpr(r, name, string);
    if (this.pending) {
      requireValue(
        this.nil.get(this.pending) === true || this.pending === value ||
          ("left" in value && value.left === this.pending),
      );
      this.pending = undefined;
    }
    out.push(new AssignmentNode(r, ref, value));
    const [a, b] = halves(ref);
    this.globals.set(addr - 8, a);
    this.globals.set(addr, b);
    for (const [reg, v] of this.regs) {
      if (typeof v !== "object") continue;
      if (v === lo) this.regs.set(reg, a);
      if (v === word) this.regs.set(reg, b);
    }
  }

  private finish(buffer: Word, r: AddrRange, out: AstNode[]) {
    requireValue(typeof buffer === "object" && "buffer" in buffer);
    const storage = this.buffers.get(buffer.buffer);
    requireValue(storage);
    this.buffers.delete(buffer.buffer);
    const { fields, type } = storage;
    const n = storage.count ?? integer(fields.get(16));
    requireValue(n > 0 && n <= 256);
    if (type === "UInt8") {
      requireValue(fields.size === n);
      const values = Array.from(
        { length: n },
        (_, i) => ({ value: expression(fields.get(32 + i), r) }),
      );
      return this.bind(
        "array",
        new CompositeExpr(r, bytes, values),
        bytes,
        out,
      );
    }
    if (storage.count === undefined) {
      requireValue(storage.capacity === n && integer(fields.get(24)) >= 2 * n);
      fields.delete(16);
      fields.delete(24);
    }
    requireValue(fields.size === n * 3);
    const items = Array.from({ length: n }, (_, i) => {
      const at = 32 + i * 32;
      requireValue(metadata(fields.get(at + 24)) === "$sSSN");
      return this.stringValue(fields.get(at), fields.get(at + 8), r);
    });
    return { items };
  }

  bind(name: string, value: ExprNode, type: TypeInfo, out: AstNode[]) {
    requireValue(!this.bindings.has(name));
    this.bindings.add(name);
    const decl = new VariableDeclNode(value.addrRange, name, type, value);
    decl.immutable = true;
    out.push(decl);
    return new VarRefExpr(value.addrRange, name, type);
  }

  call(i: IRInstruction, out: AstNode[]) {
    const r = range(i), name = i.callTarget;
    const raw = this.r2.getMangledName?.(i.callTargetAddr!)?.replace(/^_/, "");
    const [a, b, c, d, e] = Array.from(
      { length: 5 },
      (_, k) => this.regs.get("x" + k),
    );
    const dst = this.regs.get("x8"), self = this.regs.get("x20");
    for (let k = 0; k <= 18; k++) this.regs.delete("x" + k);
    // No full 128-bit vector register is preserved across a call.
    for (const reg of this.regs.keys()) {
      if (reg.startsWith("q")) this.regs.delete(reg);
    }
    const result = (lo: Word, hi?: Word) => {
      this.regs.set("x0", lo);
      this.regs.set("x1", hi);
    };
    const indirect = (lo: Word, hi?: Word, size = 8, hiSize = 8) => {
      requireValue(typeof dst === "object" && "stack" in dst);
      this.save(dst.stack, lo, size);
      if (hi !== undefined) this.save(dst.stack + 8, hi, hiSize);
    };
    const fromStack = (addr: Word, offset = 0) => {
      requireValue(typeof addr === "object" && "stack" in addr);
      return this.load(addr, offset, 8, r);
    };
    const utf8 = (text: ExprNode) =>
      new MemberAccessExpr(
        r,
        text,
        "utf8",
        new TypeInfo("String.UTF8View", 128),
      );
    const copy = (view: ExprNode) => {
      requireValue(view.typeInfo?.name === "String.UTF8View");
      result(
        this.bind("bytes", new CallExpr(r, "Array", [view], bytes), bytes, out),
      );
    };
    switch (name) {
      case "swift_bridgeObjectRelease":
      case "swift_release":
      case "Swift.String.outlinedDestroy":
        return;
      case "swift_bridgeObjectRetain":
        return result(a);
      case "Swift.CommandLine.arguments.getter":
        return result(
          new MemberAccessExpr(
            r,
            new VarRefExpr(r, "CommandLine"),
            "arguments",
            strings,
          ),
        );
      case "Swift.String.init":
        requireValue(
          raw ===
              "$sSS21_builtinStringLiteral17utf8CodeUnitCount7isASCIISSBp_BwBi1_tcfC" &&
            c === 1n,
        );
        return result(
          ...halves(
            literal(r, swiftASCIILiteral(this.r2, integer(a), integer(b))),
          ),
        );
      case "Swift.print.defaultArg1":
        return result(...halves(literal(r, " ")));
      case "Swift.print.defaultArg2":
        return result(...halves(literal(r, "\n")));
      case "Swift.readLine.defaultArg0":
        return result(1n);
      case "Swift.readLine": {
        requireValue(!this.pending && (a === 0n || a === 1n));
        const read = new CallExpr(
          r,
          "readLine",
          a ? [] : [new ConstExpr(r, 0, TypeInfo.boolean())],
          new TypeInfo("String?", 128),
        );
        if (!a) read.argumentLabels = ["strippingNewline"];
        this.pending = read;
        return result(...halves(read));
      }
      case "Swift.print": {
        requireValue(!this.pending && typeof a === "object");
        const list = "buffer" in a ? this.finish(a, r, out) : a;
        requireValue("items" in list);
        const sep = this.stringValue(b, c, r), term = this.stringValue(d, e, r);
        requireValue(
          sep instanceof ConstExpr && typeof sep.value === "string" &&
            term instanceof ConstExpr && typeof term.value === "string",
        );
        const print = new CallExpr(r, "print", []);
        swiftPrintArguments(print, list.items, sep.value, term.value);
        out.push(new ExprStmtNode(r, print));
        return;
      }
      case "fflush":
      case "exit": {
        requireValue(!this.pending && (name === "exit" || a === 0n));
        const call = new CallExpr(r, name, [
          name === "exit" ? expression(a, r) : new VarRefExpr(r, "nil"),
        ]);
        call.doesNotReturn = name === "exit";
        out.push(new ExprStmtNode(r, call));
        return;
      }
      case "Swift._allocateUninitializedArray":
      case "swift_allocObject": {
        const optimized = name === "swift_allocObject";
        const type = optimized ? metadata(a) : metadata(b);
        if (optimized) {
          requireValue(
            type === "$ss23_ContiguousArrayStorageCyypGMd" && c === 7n &&
              integer(b) >= 64,
          );
        } else requireValue(type === "$sypN+8" || type === "$ss5UInt8VN");
        this.buffers.set(i.addr, {
          type: type === "$ss5UInt8VN" ? "UInt8" : "Any",
          count: optimized ? undefined : integer(a),
          capacity: optimized ? (integer(b) - 32) / 32 : undefined,
          fields: new Map(),
        });
        return result({ buffer: i.addr });
      }
      case "Swift._finalizeUninitializedArray":
        return result(this.finish(a, r, out));
      case "Swift.String.utf8.getter":
        return result(...halves(utf8(this.stringValue(a, b, r))));
      case "Swift._copyCollectionToContiguousArray":
        requireValue(raw?.includes("FSS8UTF8ViewV_T"));
        return copy(utf8(this.stringValue(a, b, r)));
      case "Swift.Array.init":
        requireValue(
          metadata(b) === "$ss5UInt8VN" && metadata(c) === "$sSS8UTF8ViewVN" &&
            metadata(d) === "Swift.String.UTF8View.Sequence.witnessTable",
        );
        return copy(pair(fromStack(a), fromStack(a, 8)));
      case "Swift.Array.count.getter":
        return result(count(a, r));
      case "Swift.Array.subscript.getter": {
        const value = index(b, a, r);
        if (value.typeInfo === string) {
          requireValue(metadata(c) === "$sSSN");
          return indirect(...halves(value));
        }
        requireValue(metadata(c) === "$ss5UInt8VN");
        return indirect(value, undefined, 1);
      }
      case "Swift.RandomAccessCollection.indices.getter": {
        const array = fromStack(self);
        requireValue(
          array instanceof ExprNode && array.typeInfo === bytes &&
            metadata(b) === "Swift.Array.RandomAccessCollection.witnessTable",
        );
        return indirect(...halves(new MemberAccessExpr(r, array, "indices")));
      }
      case "Swift.Collection.makeIterator": {
        requireValue(metadata(b) === "Swift.Range.Collection.witnessTable");
        const iterator = pair(fromStack(self), fromStack(self, 8));
        requireValue(
          iterator instanceof MemberAccessExpr && iterator.member === "indices",
        );
        return indirect({ iterator });
      }
      case "Swift.IndexingIterator.next": {
        const it = fromStack(self);
        requireValue(typeof it === "object" && "iterator" in it);
        return indirect(
          new VarRefExpr(r, "i", int),
          { end: it.iterator },
          8,
          1,
        );
      }
      case "Swift.String.UTF8View.Sequence.witnessTable":
      case "Swift.Range.Collection.witnessTable":
      case "Swift.Array.RandomAccessCollection.witnessTable":
        return result({ metadata: name });
    }
    if (
      /^(?:sym\.)?_+swift_instantiateConcreteTypeFromMangledName(?:V2)?$/.test(
        name ?? "",
      )
    ) {
      return result({
        metadata: this.r2.getMangledName?.(integer(a))?.replace(/^_/, "") ?? "",
      });
    }
    const info = swiftSymbolInfo(raw);
    requireValue(!this.pending && stringPredicate(info));
    const arg = this.stringValue(a, b, r);
    const call = new CallExpr(r, info.path[1], [
      arg instanceof VarRefExpr ? new VarRefExpr(r, arg.name, string) : arg,
    ], TypeInfo.boolean());
    call.targetAddr = i.callTargetAddr;
    call.argumentLabels = [info.labels[0] ?? "_"];
    this.pending = call;
    result(call);
  }
}
