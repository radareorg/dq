// src/codegen/DartCodeGenerator.ts
// Dart backend: renders the high-level AST as Dart-flavored pseudocode for
// AOT-compiled Flutter snapshots.
//
// Two Dart-specific behaviors set this apart from the C backend:
//   * Small integers (Smi) are stored tagged as `value << 1`; integer
//     constants are decoded to their logical value (see decodeSmi) so the
//     source reads in Dart terms rather than machine terms.
//   * Recovered C types are lowered to Dart spellings (int/double/bool/String)
//     and register-indirect dispatch is rendered as a call through the loaded
//     closure/function pointer.
//
// A raw memory read that could not be resolved to a field access is spelled
// `load(addr)`; it denotes reading a tagged word at `addr`.

import { CodeGenerator, renderCallCallee } from "./codegen.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { storeAddressExpression } from "../ast/AstTraversal.ts";
import { FunctionType } from "../ir/IRTypes.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import {
  cleanDartType,
  dartSourceType,
  decodeSmi,
  parseDartSignature,
} from "../semantics/DartTypes.ts";
import { analyzeDartConstants } from "../semantics/DartSmi.ts";
import type { DartPoolRef } from "../r2/Radare2Client.ts";
import { GlobalConfig } from "../utils/Config.ts";
import {
  humanizeSymbolName,
  isRegisterCallTarget,
} from "../utils/SymbolName.ts";

/** Resolves a Dart ObjectPool byte offset to its decoded slot value. */
export type PoolResolver = (offset: number) => DartPoolRef | undefined;

/** Resolves a function address to its recovered Dart signature string. */
export type SignatureResolver = (addr: number) => string | undefined;

export class DartCodeGenerator implements CodeGenerator {
  private indentSize = 2;
  /** True while rendering a function whose return type is bool. */
  private returnIsBool = false;
  /** Whether to decode Smi constants (pdqe.dart.smi, default on). */
  private readonly decodeSmiConstants: boolean;
  /**
   * Depth counter: while > 0 we are inside an address computation or a shift
   * amount, where an integer constant is a byte offset / shift count rather
   * than a tagged Smi literal, so Smi decoding is suppressed.
   */
  private rawIntDepth = 0;
  /** Constants that meet untagged values in this function (see DartSmi). */
  private rawConsts = new Set<ConstExpr>();
  /** Constants rendered in hex: bitwise keys and masks. */
  private hexConsts = new Set<ConstExpr>();
  /** Depth counter: > 0 while rendering an operand of `&`, `|` or `^`. */
  private bitwiseDepth = 0;
  /**
   * Straight-line tracking of registers loaded with a pool base (`reg = pp +
   * base`) so the second half of a two-step large-pool access (`load(reg +
   * off)`) resolves. Reset at control-flow boundaries to stay sound.
   */
  private poolBaseRegs = new Map<string, number>();

  constructor(
    private humanizeSymbols = true,
    private poolResolver?: PoolResolver,
    private sigResolver?: SignatureResolver,
  ) {
    this.decodeSmiConstants = GlobalConfig.getBoolean("dart.smi") !== false;
  }

  private symbolName(name: string): string {
    const humanized = this.humanizeSymbols ? humanizeSymbolName(name) : name;
    // Dart AOT names carry a `method.` flag prefix; drop it so a call reads as
    // `Class.method(...)`. Other prefixes (stub., field.) stay as-is.
    return humanized.replace(/^method\./, "");
  }

  /** The recovered Dart signature (cleaned types) for a function, if any. */
  private dartSignature(
    fn: FunctionNode,
  ): { ret: string; args: string[] } | undefined {
    const addr = fn.addrRange?.[0];
    if (!this.sigResolver || typeof addr !== "number") return undefined;
    const raw = this.sigResolver(addr);
    if (!raw) return undefined;
    const parsed = parseDartSignature(raw);
    if (!parsed) return undefined;
    return {
      ret: cleanDartType(parsed.ret),
      args: parsed.args.map(cleanDartType),
    };
  }

  generateFunction(fn: FunctionNode): string {
    const sig = fn.signature as FunctionType;
    // Prefer the Dart-recovered signature (receiver + return type) when
    // available; it is more accurate than the register-derived one.
    const dartSig = this.dartSignature(fn);
    const params = dartSig
      ? dartSig.args
        .map((t, i) => `${t} ${i === 0 ? "this" : "arg" + i}`)
        .join(", ")
      : sig.parameters
        .map((p) => `${dartSourceType(p.type.name)} ${p.name}`)
        .join(", ");
    const ret = dartSig ? dartSig.ret : dartSourceType(sig.returnType.name);
    this.returnIsBool = ret === "bool";
    let out = "";
    if (fn.annotation) out += `// ${fn.annotation}\n`;
    out += `${ret} ${this.symbolName(fn.name)}(${params}) {\n`;
    this.poolBaseRegs.clear();
    const consts = analyzeDartConstants(fn);
    this.rawConsts = this.decodeSmiConstants ? consts.raw : new Set();
    this.hexConsts = consts.bitwise;
    out += this.generateBlock(fn.body, 1);
    out += `}\n`;
    return out;
  }

  public generateBlock(block: BlockNode, indentLevel: number): string {
    let out = "";
    for (const stmt of block.statements) {
      out += this.generateStatement(stmt, indentLevel) + "\n";
    }
    return out;
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const type = dartSourceType(n.typeDesc?.name);
        const decl = type === "dynamic" ? "var" : type;
        const init = n.initializer
          ? ` = ${this.generateExpression(n.initializer as ExprNode)}`
          : "";
        this.notePoolBase(n.name, n.initializer as ExprNode | undefined);
        return `${pad}${decl} ${n.name}${init};`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        if (this.returnIsBool && n.expr && n.expr.kind === AstKind.Const) {
          const v = (n.expr as ConstExpr).value;
          if (v === 0 || v === 1) return `${pad}return ${v === 1};`;
        }
        const expr = n.expr
          ? " " + this.generateExpression(n.expr as ExprNode)
          : "";
        return `${pad}return${expr};`;
      }
      case AstKind.Block: {
        this.poolBaseRegs.clear();
        const block = node as BlockNode;
        const label = block.breakLabel ? block.breakLabel + ": " : "";
        const body = this.generateBlock(block, indentLevel + 1);
        this.poolBaseRegs.clear();
        return `${pad}${label}{\n${body}${pad}}`;
      }
      case AstKind.Break: {
        this.poolBaseRegs.clear();
        const label = (node as BreakNode).loopLabel;
        return `${pad}break${label ? " " + label : ""};`;
      }
      case AstKind.Continue:
        this.poolBaseRegs.clear();
        return `${pad}continue;`;
      case AstKind.Label: {
        const n = node as LabelNode;
        this.poolBaseRegs.clear();
        return `${pad}${n.name}:`;
      }
      case AstKind.Goto: {
        const n = node as GotoNode;
        this.poolBaseRegs.clear();
        // Dart has no goto; keep the target visible as a comment.
        return `${pad}// goto ${n.label};`;
      }
      case AstKind.ExprStmt: {
        const expr = (node as any).expr as ExprNode;
        return `${pad}${this.generateExpression(expr)};`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        const value = this.generateExpression(n.value as ExprNode);
        if ((n.target as ExprNode).kind === AstKind.VarRef) {
          this.notePoolBase(
            (n.target as VarRefExpr).name,
            n.value as ExprNode,
          );
        }
        // A store through a dereferenced pointer has no lvalue spelling in
        // Dart; render it as an explicit memory write.
        const address = storeAddressExpression(n.target as ExprNode);
        if (address) return `${pad}store(${this.rawExpr(address)}, ${value});`;
        return `${pad}${
          this.generateExpression(n.target as ExprNode)
        } = ${value};`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        this.poolBaseRegs.clear();
        let str = `${pad}if (${this.condition(n.condition as ExprNode)}) {\n${
          this.generateBlock(n.thenBlock, indentLevel + 1)
        }${pad}}`;
        if (n.elseBlock) {
          str += ` else {\n${
            this.generateBlock(n.elseBlock, indentLevel + 1)
          }${pad}}`;
        }
        this.poolBaseRegs.clear();
        return str;
      }
      case AstKind.Loop: {
        this.poolBaseRegs.clear();
        const out = this.generateLoop(node as LoopNode, indentLevel);
        this.poolBaseRegs.clear();
        return out;
      }
      case AstKind.Switch: {
        this.poolBaseRegs.clear();
        const out = this.generateSwitch(node as SwitchNode, indentLevel);
        this.poolBaseRegs.clear();
        return out;
      }
      default:
        return `${pad}// [unsupported statement: ${AstKind[node.kind]}]`;
    }
  }

  private generateLoop(n: LoopNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (n.loopType) {
      case LoopType.DoWhile:
        return `${pad}do {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}} while (${this.condition(n.condition as ExprNode)});`;
      case LoopType.While:
        return `${pad}while (${this.condition(n.condition as ExprNode)}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
      case LoopType.For: {
        const init = n.init
          ? this.generateStatement(n.init, 0).trim().replace(/;$/, "")
          : "";
        const cond = n.condition ? this.condition(n.condition as ExprNode) : "";
        const iter = this.iterExpr(n.iter);
        return `${pad}for (${init}; ${cond}; ${iter}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
      }
      case LoopType.ForIn:
        return `${pad}for (final ${
          this.generateExpression(n.iterationVariable as ExprNode)
        } in ${this.generateExpression(n.iterable as ExprNode)}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
    }
    return `${pad}// [unsupported loop]`;
  }

  private iterExpr(iter: AstNode | undefined): string {
    if (!iter) return "";
    const stmts = iter.kind === AstKind.Block
      ? (iter as BlockNode).statements
      : [iter];
    return stmts
      .map((s) => this.generateStatement(s, 0).trim().replace(/;$/, ""))
      .join(", ");
  }

  private generateSwitch(n: SwitchNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    let str = `${pad}switch (${
      this.generateExpression(n.expr as ExprNode)
    }) {\n`;
    for (const c of n.cases) str += this.generateCase(c, indentLevel + 1);
    str += `${pad}}`;
    return str;
  }

  private generateCase(c: SwitchCase, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    const label = c.label === "default"
      ? "default:"
      : `case ${c.label}:${this.printableCharComment(c.label)}`;
    let out = `${pad}${label}\n`;
    const stmts = [...c.body.statements];
    const last = stmts[stmts.length - 1];
    const terminated = last &&
      (last.kind === AstKind.Break || last.kind === AstKind.Return ||
        last.kind === AstKind.Continue || last.kind === AstKind.Goto);
    for (const stmt of stmts) {
      out += this.generateStatement(stmt, indentLevel + 1) + "\n";
    }
    // Dart forbids implicit fall-through out of a non-empty case.
    if (stmts.length > 0 && !terminated) {
      out += `${" ".repeat((indentLevel + 1) * this.indentSize)}break;\n`;
    }
    return out;
  }

  /** ` // 'A'` when a case value is a printable ASCII character. */
  private printableCharComment(label: number | string): string {
    const value = Number(label);
    if (!Number.isInteger(value) || value < 0x20 || value > 0x7e) return "";
    const ch = String.fromCharCode(value);
    return ` // '${ch === "'" ? "\\'" : ch}'`;
  }

  /** Conditions must be bool in Dart; scalars compare against zero. */
  private condition(expr: ExprNode): string {
    const text = this.generateExpression(expr);
    return isBooleanShaped(expr) ? text : `${text} != 0`;
  }

  public generateExpression(node: ExprNode): string {
    switch (node.kind) {
      case AstKind.Const:
        return this.generateConst(node as ConstExpr);
      case AstKind.EnumConst:
        return node.toString();
      case AstKind.VarRef: {
        const name = (node as VarRefExpr).name;
        const alias = DartCodeGenerator.REG_ALIASES[name.toLowerCase()];
        if (alias) return alias;
        return /^(?:sym|reloc|imp|loc|method|fcn)\./.test(name)
          ? this.symbolName(name)
          : name;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        return `${this.generateExpression(n.object)}.${n.member}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        if (String(n.op) === "*") {
          return this.renderLoad(n.operand as ExprNode);
        }
        return `(${n.op}${this.generateExpression(n.operand as ExprNode)})`;
      }
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call: {
        const n = node as CallExpr;
        const args = n.args.map((a) => this.generateExpression(a)).join(", ");
        if (n.callee) {
          return `${
            renderCallCallee(
              n.callee,
              (callee) => this.generateExpression(callee),
            )
          }(${args})`;
        }
        if (isRegisterCallTarget(n.func)) {
          // Indirect dispatch through a loaded closure/function pointer.
          return `(${n.func})(${args})`;
        }
        return `${this.symbolName(n.func)}(${args})`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        const inner = this.generateExpression(n.expr as ExprNode);
        const type = dartSourceType(n.toType?.name);
        return type === "void" || type === "dynamic"
          ? inner
          : `(${inner} as ${type})`;
      }
      case AstKind.Deref: {
        const obj = (node as any).expr as ExprNode;
        return this.renderLoad(obj);
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        return `(${this.condition(n.condition)} ? ${
          this.generateExpression(n.whenTrue)
        } : ${this.generateExpression(n.whenFalse)})`;
      }
      default:
        return node.toString();
    }
  }

  private generateConst(n: ConstExpr): string {
    const tn = (n.typeInfo as any)?.name;
    if (
      (tn === "bool" || tn === "int1_t") && (n.value === 0 || n.value === 1)
    ) {
      return `${n.value === 1}`;
    }
    if (typeof n.value === "string") return this.dartString(n.value);
    const ascii = (n as any).asciiComment;
    if (typeof ascii === "string") return this.dartString(ascii);

    if (typeof n.value === "number") {
      const flt = (n as any).floatComment;
      if (typeof flt === "string") return `${n.value} /* ${flt} */`;
      // Small-integer decoding: a tagged Smi is `value << 1`; show the logical
      // value with the raw machine constant kept in a comment so the mapping
      // back to disassembly stays visible.
      if (
        this.decodeSmiConstants && this.rawIntDepth === 0 && n.value !== 0 &&
        !n.integerFormat?.literal && !this.rawConsts.has(n)
      ) {
        const smi = decodeSmi(n.value);
        if (smi !== undefined && Math.abs(n.value) <= 0x40000000) {
          return `${smi} /* smi 0x${(n.value >>> 0).toString(16)} */`;
        }
      }
      if (
        (this.bitwiseDepth > 0 || this.hexConsts.has(n)) &&
        Number.isSafeInteger(n.value) && n.value >= 10
      ) {
        return `0x${n.value.toString(16)}`;
      }
      return `${n.value}`;
    }
    return `${n.value}`;
  }

  // Dedicated arm64 registers reserved by the Dart AOT runtime. Rendering them
  // with their runtime role (null object, thread, object pool, heap base, and
  // the stack/frame/link pointers) is what turns raw register soup into
  // recognizable Dart calling-convention code. See runtime/vm/constants_arm64.h
  // (NULL_REG=R22, THR=R26, PP=R27, HEAP_BITS=R28, SP=R15, FP=R29, LR=R30).
  private static readonly REG_ALIASES: Readonly<Record<string, string>> = {
    "x22": "null",
    "w22": "null",
    "x26": "thr",
    "w26": "thr",
    "x27": "pp",
    "w27": "pp",
    "x28": "heap",
    "w28": "heap",
    "x15": "sp",
    "w15": "sp",
    "x29": "fp",
    "w29": "fp",
    "x30": "lr",
    "w30": "lr",
  };

  /** Render an expression treating integer constants as raw (no Smi decode). */
  private rawExpr(expr: ExprNode): string {
    this.rawIntDepth++;
    try {
      return this.generateExpression(expr);
    } finally {
      this.rawIntDepth--;
    }
  }

  private dartString(s: string): string {
    const escaped = s
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\n/g, "\\n")
      .replace(/\$/g, "\\$");
    return `'${escaped}'`;
  }

  /**
   * Render a memory read. A read from the object pool (`[PP + off]`) is
   * resolved to the decoded slot value — a string literal, a method/closure
   * name, or a typed object reference — so the reader sees the Dart constant
   * rather than a raw pool offset. Every other address renders as `load(addr)`.
   */
  private renderLoad(addr: ExprNode): string {
    const off = this.poolOffset(addr);
    if (off !== undefined) {
      const resolved = this.renderPoolRef(off);
      if (resolved !== undefined) return resolved;
    }
    return `load(${this.rawExpr(addr)})`;
  }

  /**
   * The object-pool byte offset of a `[PP + off]` address, else undefined. PP
   * is the Dart AOT object-pool register (R27 on arm64).
   */
  private poolOffset(addr: ExprNode): number | undefined {
    if (addr.kind === AstKind.VarRef) {
      const name = (addr as VarRefExpr).name.toLowerCase();
      if (/^[wx]27$/.test(name)) return 0;
      // A register that was loaded with `pp + base` (the first half of a
      // two-step large-pool access) carries that base.
      const tracked = this.poolBaseRegs.get(name);
      if (tracked !== undefined) return tracked;
    }
    // A large pool is addressed in two steps (`add xN, pp, #base` then
    // `ldr [xN, #off]`); when folded this nests as `((pp + base) + off)`, so
    // accumulate a pool-relative base with a constant offset recursively.
    if (addr.kind === AstKind.Binary) {
      const b = addr as BinaryExpr;
      if (String(b.op) !== "+") return undefined;
      const l = b.left as ExprNode;
      const rt = b.right as ExprNode;
      const lv = l.kind === AstKind.Const ? (l as ConstExpr).value : undefined;
      const rv = rt.kind === AstKind.Const
        ? (rt as ConstExpr).value
        : undefined;
      if (typeof rv === "number" && rv >= 0) {
        const base = this.poolOffset(l);
        if (base !== undefined) return base + rv;
      }
      if (typeof lv === "number" && lv >= 0) {
        const base = this.poolOffset(rt);
        if (base !== undefined) return base + lv;
      }
    }
    return undefined;
  }

  /**
   * Record whether a register now holds a pool base. `reg = pp + base` (or a
   * copy/adjustment of another pool-base register) makes `reg` a pool base;
   * any other assignment clears it. A memory load value is not an address, so
   * `reg = load(...)` correctly clears the tracking.
   */
  private notePoolBase(name: string, value: ExprNode | undefined): void {
    const reg = name.toLowerCase();
    const off = value && value.kind !== AstKind.Deref
      ? this.poolOffset(value)
      : undefined;
    if (off !== undefined) this.poolBaseRegs.set(reg, off);
    else this.poolBaseRegs.delete(reg);
  }

  /** Render a resolved pool slot, or undefined to fall back to load(). */
  private renderPoolRef(offset: number): string | undefined {
    if (!this.poolResolver) return undefined;
    const ref = this.poolResolver(offset);
    if (!ref) return undefined;
    switch (ref.kind) {
      case "string":
      case "one_byte_string":
      case "two_byte_string":
        return this.dartString(ref.name);
      case "function":
      case "code":
      case "closure":
      case "native_function":
        // A loaded function/closure object: show its tear-off name.
        return ref.name ? this.symbolName(ref.name) : undefined;
      case "mint":
      case "immediate":
        // An integer boxed in the pool.
        return ref.name || undefined;
      default:
        // Types and other objects (type_arguments, instance, array,
        // canonical_set, base_object, ...): show the name when the pool
        // carries one, tagged with its kind; otherwise fall back to load().
        return ref.name
          ? `${this.symbolName(ref.name)} /* ${ref.kind} */`
          : undefined;
    }
  }

  /**
   * True for `heap << 32` — the constant part of Dart's compressed-pointer
   * decompression, where the heap-base register (R28) supplies the high 32
   * bits of a 4GB-aligned heap.
   */
  private isHeapShift(e: ExprNode): boolean {
    if (e.kind !== AstKind.Binary) return false;
    const b = e as BinaryExpr;
    if (String(b.op) !== "<<") return false;
    const base = b.left as ExprNode;
    const amt = b.right as ExprNode;
    const isHeap = base.kind === AstKind.VarRef &&
      /^[wx]28$/.test((base as VarRefExpr).name.toLowerCase());
    const is32 = amt.kind === AstKind.Const && (amt as ConstExpr).value === 32;
    return isHeap && is32;
  }

  private generateBinary(n: BinaryExpr): string {
    const op = String(n.op);
    // Dart compressed-pointer decompression: `x + (heap << 32)` reconstructs a
    // 64-bit heap pointer from a 32-bit compressed value.
    if (op === "+") {
      const l = n.left as ExprNode;
      const rgt = n.right as ExprNode;
      if (this.isHeapShift(rgt)) return `decompress(${this.rawExpr(l)})`;
      if (this.isHeapShift(l)) return `decompress(${this.rawExpr(rgt)})`;
    }
    // Only comparisons and logical connectives operate on Dart values, where an
    // integer constant is a genuine Smi literal. Every arithmetic, bitwise and
    // shift operand is ambiguous (byte offsets, pointer math, shift counts), so
    // its constants render raw to avoid misreporting an offset as a Smi.
    const isValueOp = op === "==" || op === "!=" || op === "<" || op === "<=" ||
      op === ">" || op === ">=" || op === "&&" || op === "||";
    const isBitwise = op === "&" || op === "|" || op === "^";
    const render = (e: ExprNode): string => {
      if (isValueOp) return this.generateExpression(e);
      if (!isBitwise) return this.rawExpr(e);
      this.bitwiseDepth++;
      try {
        return this.rawExpr(e);
      } finally {
        this.bitwiseDepth--;
      }
    };
    const left = render(n.left as ExprNode);
    // `x + -8` reads better as `x - 8`.
    const rn = n.right as ExprNode;
    const rv = rn.kind === AstKind.Const ? (rn as ConstExpr).value : undefined;
    if (op === "+" && typeof rv === "number" && rv < 0) {
      return `(${left} - ${-rv})`;
    }
    const right = render(rn);
    switch (op) {
      case "asr": // arithmetic shift right: Dart `>>` on int is arithmetic
        return `(${left} >> ${right})`;
      case "~%": // ESIL signed modulo
        return `(${left}.remainder(${right}))`;
      case "rol":
        return `_rotl(${left}, ${right})`;
      case "ror":
        return `_rotr(${left}, ${right})`;
      case "signext":
        return left;
      default:
        return `(${left} ${op} ${right})`;
    }
  }
}
