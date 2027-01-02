import { counterGuard } from "./CounterGuard.ts";
import { renderBoolean } from "./BooleanLiterals.ts";
import { integerLimit } from "./IntegerLimits.ts";
import { TypeInfo } from "../ir/IR.ts";
// src/codegen/CCodeGenerator.ts
// -----------------------------------------------------------------------------
// Default C backend for the CodeGenerator interface.
// Traverses the high-level AST and emits properly formatted C code
// (indentation, braces, semicolons), handling all statement and expression kinds.
// -----------------------------------------------------------------------------

import {
  CodeGenerator,
  renderCallCallee,
  type RenderedSource,
  withBitwiseHexLiterals,
} from "./codegen.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { isFunctionAddress } from "./LineAddresses.ts";
import { IntegerC } from "./IntegerC.ts";
import { cFunctionAttributes } from "./FunctionAttributes.ts";
import {
  formatHintedInteger,
  formatMemoryMappedInteger,
} from "../ir/IntegerFormat.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { typeShape } from "../types/CTypeParser.ts";
import {
  constantByteAddress,
  indexedByteAddress,
} from "../semantics/MemoryAddress.ts";
import {
  isRegisterCallTarget,
  symbolToCIdentifier,
} from "../utils/SymbolName.ts";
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
  ContinueNode,
  EnumConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  nullishKind,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, FunctionType } from "../ir/IRTypes.ts";
import { jniDispatchCallInfo } from "../semantics/JNI.ts";
import {
  formatArguments,
  formatCall,
  FormatSlot,
} from "../semantics/Printf.ts";
import {
  integerPredicate,
  isComparisonOperator,
  nullPointer,
} from "../ast/Condition.ts";
import type { StructLayouts } from "../types/StructLayout.ts";

/** Marker prefixed to statements while line addresses are tracked. */
const ADDR_TAG = /\x01([0-9a-f]+)\x02/;
const ADDR_TAGS = /\x01[0-9a-f]+\x02/g;

// Match the ESIL handlers near zero and at non-finite scale factors.
// Helpers also keep the evaluation of each operand single-shot.
const esilMathHelpers = new Map([
  [
    "__reflow_esil_log2p1",
    `static inline double __reflow_esil_log2p1(double x) {
    return fabs(x) < 0.5 ? log1p(x) / 0.6931471805599453 : log2(1 + x);
}`,
  ],
  [
    "__reflow_esil_exp2m1",
    `static inline double __reflow_esil_exp2m1(double x) {
    return fabs(x) < 0.5 ? expm1(x * 0.6931471805599453) : exp2(x) - 1;
}`,
  ],
  [
    "__reflow_esil_fscale",
    `#include <limits.h>
static inline double __reflow_esil_fscale(double x, double scale) {
    if (!isfinite(scale)) return x * exp2(scale);
    int shift = scale >= INT_MAX ? INT_MAX : scale <= INT_MIN ? INT_MIN : (int)scale;
    return scalbn(x, shift);
}`,
  ],
]);

/** Definitions already visible in one C translation unit. */
export class CSourceContext {
  readonly helpers = new Set<string>();
  readonly signatures = new Map<number, FunctionType>();
}

// Symbol cleanup can strip leading underscores. Trust a verified import
// target, never a lookalike local function called error or errno_location.
function errnoAccessor(call: CallExpr): boolean {
  const name = call.functionSummary?.forwardTarget?.name ?? call.func;
  return !call.callee && !call.receiver && !call.args.length &&
    /^(?:sym\.imp\.)?__(?:error|errno_location)$/.test(name) &&
    /^int\s*\*$/.test(call.typeInfo?.name ?? "");
}

export class CCodeGenerator implements CodeGenerator {
  private indentSize = 4;
  private hardwareDefinitions = new Map<string, string>();
  private integerC = new IntegerC(
    (expression) => this.generateExpression(expression, 0),
    () => this.showCasts(),
    (node) => this.storageType(node),
  );

  declare casts?: boolean;
  protected showCasts(): boolean {
    return this.recompile ||
      (this.casts ?? GlobalConfig.getBoolean("casts") === true);
  }
  private storageTypes = new Map<string, TypeInfo>();
  protected currentReturnType?: TypeInfo;
  protected cArrayViews = true;
  /**
   * Set while generateFunctionWithLineAddrs runs: every rendered statement
   * is prefixed with an invisible marker naming its start address, so the
   * per-line addresses survive the string concatenation of nested blocks.
   */
  private tagAddrs = false;
  /** When true, clean demangled Swift/C++ names; else strip + sanitize. */
  constructor(
    private humanizeSymbols = false,
    readonly recompile = false,
    readonly structLayouts?: () => StructLayouts,
  ) {}

  private standardHeaders = false;
  private stream?: CSourceContext;

  /** Scope header-dependent spellings to this render, including pdqc. */
  renderFunction(
    fn: FunctionNode,
    locations: boolean,
    includes: boolean,
    stream?: CSourceContext,
  ): RenderedSource {
    const previous = this.standardHeaders;
    const previousStream = this.stream;
    this.stream = stream;
    if (this.recompile) stream?.signatures.set(fn.addrRange[0], fn.signature);
    this.standardHeaders = includes;
    try {
      return locations
        ? this.generateFunctionWithLineAddrs(fn)
        : { code: this.generateFunction(fn) };
    } finally {
      this.standardHeaders = previous;
      this.stream = previousStream;
    }
  }

  protected integerLimitName(
    bits: number,
    unsigned: boolean,
    limit: "MAX" | "MIN",
  ): string {
    const prefix = this.standardHeaders
      ? (unsigned ? "UINT" : "INT")
      : (unsigned ? "UT" : "ST");
    return prefix + bits + "_" + limit;
  }

  protected unsignedMax(bits: number): string {
    return this.integerLimitName(bits, true, "MAX");
  }

  generatePreamble(fn?: FunctionNode): string {
    const local = (type: string) =>
      fn?.body.statements.some((s) =>
        s instanceof VariableDeclNode && s.typeInfo.name === type
      );
    return [
      "#include <stdint.h>",
      "#include <stdlib.h>",
      "#include <stdbool.h>",
      "#include <stdio.h>",
      ...(local("va_list") ? ["#include <stdarg.h>"] : []),
      ...(local("struct sigaction") ? ["#include <signal.h>"] : []),
      "#include <string.h>",
      "#include <errno.h>",
    ].join("\n");
  }

  protected resetDefinitions(): void {
    this.hardwareDefinitions.clear();
    this.integerC.helpers.clear();
  }

  generateFunction(fn: FunctionNode): string {
    this.resetDefinitions();
    // Signature
    const sig = fn.signature;
    this.storageTypes = new Map(
      sig.parameters.map((parameter) => [parameter.name, parameter.type]),
    );
    this.currentReturnType = sig.returnType;
    const retType = sig.returnType.name;
    const params = sig.parameters
      .map((p) => this.parameterDeclaration(p.type.name, p.name))
      .join(", ");
    const attributes = cFunctionAttributes(fn);
    let out = `${attributes.prefix}${retType} ${
      this.cIdentifier(fn.name)
    }(${params}) {${attributes.notes ? ` /* ${attributes.notes} */` : ""}\n`;

    // Body
    out += this.generateBlock(fn.body, 1);

    out += `}\n`;
    return this.withDefinitions(out);
  }

  protected withDefinitions(out: string): string {
    const definitions = [
      ...this.hardwareDefinitions.values(),
      ...[...this.integerC.helpers.values()].filter((helper) => {
        if (this.stream?.helpers.has(helper)) return false;
        this.stream?.helpers.add(helper);
        return true;
      }),
    ];
    return definitions.join("\n") + (definitions.length ? "\n\n" : "") + out;
  }

  protected parameterDeclaration(type: string, name: string): string {
    if (type === "..." || name === "...") return "...";
    const array = /^(.*?)(\[[\d\s]+\])$/.exec(type);
    if (array) return `${array[1].trim()} ${name}${array[2]}`;
    const codePointer = /\(\s*([*^]+)\s*\)/;
    return codePointer.test(type)
      ? type.replace(codePointer, (_, pointer) => `(${pointer}${name})`)
      : `${type} ${name}`;
  }

  /**
   * Like generateFunction, but also returns one REAL address per output
   * line: the start address of the innermost statement beginning on that
   * line (`} else {` carries the else branch), the function address for
   * the signature and closing brace. Lines that only close a construct
   * and nodes with no address inside the function yield undefined.
   */
  generateFunctionWithLineAddrs(
    fn: FunctionNode,
  ): RenderedSource & { addrs: Array<number | undefined> } {
    this.tagAddrs = true;
    let code: string;
    try {
      code = this.generateFunction(fn);
    } finally {
      this.tagAddrs = false;
    }
    const [start] = fn.addrRange;
    const lines = code.replace(/\n$/, "").split("\n");
    const statementAddrs: Array<number | undefined> = Array(lines.length).fill(
      undefined,
    );
    let sawStatement = false;
    const addrs = lines.map((line, i) => {
      const tag = ADDR_TAG.exec(line);
      if (!tag) {
        return !sawStatement || i === lines.length - 1
          ? start || undefined
          : undefined;
      }
      sawStatement = true;
      const addr = parseInt(tag[1], 16);
      if (!isFunctionAddress(fn, addr)) return;
      statementAddrs[i] = addr;
      return addr;
    });
    const clean = lines.map((line) => line.replace(ADDR_TAGS, ""));
    return { code: clean.join("\n") + "\n", addrs, statementAddrs };
  }

  private addrTag(node: AstNode): string {
    const addr = node.addrRange?.[0];
    return this.tagAddrs && addr ? `\x01${addr.toString(16)}\x02` : "";
  }

  /** Generate code for a block of statements at given indent level. */
  public generateBlock(block: BlockNode, indentLevel: number): string {
    const enclosing = this.storageTypes;
    this.storageTypes = new Map(enclosing);
    let out = "";
    for (const stmt of block.statements) {
      // A statement that renders to nothing (e.g. a dropped `this = this`
      // spill in the C++ backend) must not leave a blank line behind.
      const rendered = this.generateStatement(stmt, indentLevel);
      if (rendered === "") continue;
      out += rendered + "\n";
    }
    this.storageTypes = enclosing;
    return out;
  }

  /** Generate code for a single statement at given indent level. */
  public generateStatement(node: AstNode, indentLevel: number): string {
    const out = this.renderStatement(node, indentLevel);
    return out === "" ? out : this.addrTag(node) + out;
  }

  protected renderCallAndReturn(
    node: ReturnNode,
    call: CallExpr,
    indent: number,
  ): string {
    const statement = this.renderStatement(
      new ExprStmtNode(call.addrRange, call),
      indent,
    );
    const exit = this.generateStatement(new ReturnNode(node.addrRange), indent);
    return `${statement}\n${exit}`;
  }

  /** Statement rendering proper; subclasses override this, not the above. */
  protected renderStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (node.kind) {
      case AstKind.Block:
        return pad + this.wrapBlockOrStmt(node, indentLevel);
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        this.storageTypes.set(n.name, n.typeInfo);
        const init = n.initializer
          ? ` = ${this.storedValue(n.initializer, n.typeInfo, indentLevel)}`
          : "";
        return `${pad}${
          this.parameterDeclaration(n.typeInfo.name, n.name)
        }${init};`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        if (
          this.currentReturnType?.name === "void" &&
          n.expr instanceof CallExpr && n.expr.typeInfo?.name === "void"
        ) {
          return this.renderCallAndReturn(n, n.expr, indentLevel);
        }
        const expr = n.expr
          ? " " +
            this.storedValue(n.expr, this.currentReturnType, indentLevel)
          : "";
        return `${pad}return${expr};`;
      }
      case AstKind.Break:
        return `${pad}break;`;
      case AstKind.Continue:
        return `${pad}continue;`;
      case AstKind.Label: {
        const n = node as LabelNode;
        return `${n.name}:`;
      }
      case AstKind.Goto: {
        const n = node as GotoNode;
        return `${pad}goto ${n.label};`;
      }
      case AstKind.ExprStmt: {
        const n = node as ExprStmtNode;
        return `${pad}${this.generateExpression(n.expr, indentLevel)};`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        const rhs = n.value;
        // Only plain, typed increments. Machine-width arithmetic may need
        // casts or masks that would be lost in a compound assignment.
        if (
          n.target instanceof VarRefExpr && rhs instanceof BinaryExpr &&
          !rhs.integer && !rhs.address && !rhs.floating && !rhs.wrapsInteger &&
          (rhs.op === BinaryOperator.Add || rhs.op === BinaryOperator.Sub) &&
          rhs.left instanceof VarRefExpr && rhs.left.name === n.target.name &&
          rhs.right instanceof ConstExpr &&
          typeof rhs.right.value === "number" &&
          Number.isSafeInteger(rhs.right.value) && rhs.right.value > 0 &&
          /^uint(?:8_t \*|32_t|64_t)$/.test(
            this.storageTypes.get(n.target.name)?.name ?? "",
          )
        ) {
          return `${pad}${
            this.generateTarget(n.target, indentLevel)
          } ${rhs.op}= ${this.generateExpression(rhs.right, indentLevel)};`;
        }
        return `${pad}${this.generateTarget(n.target, indentLevel)} = ${
          this.storedValue(
            n.value,
            n.target instanceof VarRefExpr
              ? this.storageTypes.get(n.target.name) ?? n.target.typeInfo
              : n.target.typeInfo,
            indentLevel,
          )
        };`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        let str = `${pad}if (${this.conditionText(n.condition, indentLevel)}) `;
        str += this.wrapBlockOrStmt(n.thenBlock, indentLevel);
        if (n.elseBlock) {
          str += `${this.addrTag(n.elseBlock)} else ${
            this.wrapBlockOrStmt(n.elseBlock, indentLevel)
          }`;
        }
        return str;
      }
      case AstKind.Loop: {
        const n = node as LoopNode;
        switch (n.loopType) {
          case LoopType.While: {
            const header = counterGuard(n, (ref) => this.storageType(ref));
            if (header) {
              const { saved, counter, slot, delta, keep, body } = header;
              const old = this.storageName(saved),
                name = this.storageName(counter);
              const op = delta > 0 ? "+" : "-";
              // Signed ++ and -- overflow at the endpoints. Use unsigned
              // arithmetic and retain the conversion on assignment.
              const update = slot.unsigned
                ? `(${old} = ${name}${op}${op})`
                : `(${old} = ${name}), (${name} = (uint${slot.bits}_t)${name} ${op} 1)`;
              return `${pad}while (${update}, ${
                this.conditionText(keep, indentLevel)
              }) ${this.wrapBlockOrStmt(body, indentLevel)}`;
            }
            return `${pad}while (${
              this.conditionText(n.condition!, indentLevel)
            }) ${
              this.wrapBlockOrStmt(
                n.body,
                indentLevel,
              )
            }`;
          }
          case LoopType.DoWhile:
            return `${pad}do ${
              this.wrapBlockOrStmt(n.body, indentLevel)
            } while (${this.conditionText(n.condition!, indentLevel)});`;
          case LoopType.For: {
            const init = n.init
              ? this.stripTrailingSemicolon(this.generateStatement(n.init, 0))
              : "";
            const cond = n.condition
              ? this.generateExpression(n.condition, indentLevel)
              : "";
            const iter = n.iter ? this.formatForIter(n.iter) : "";
            return `${pad}for (${init}; ${cond}; ${iter}) ${
              this.wrapBlockOrStmt(n.body, indentLevel)
            }`;
          }
        }
        break;
      }
      case AstKind.Switch: {
        const n = node as SwitchNode;
        let str = `${pad}switch (${
          this.generateExpression(n.expr, indentLevel)
        }) {\n`;
        for (const c of n.cases) {
          str +=
            this.generateStatement(c, indentLevel + 1).replace(/\n+$/, "") +
            "\n";
        }
        str += `${pad}}`;
        return str;
      }
      case AstKind.SwitchCase: {
        const c = node as SwitchCase;
        const label = c.label === "default" ? "default" : `case ${c.label}`;
        let str = `${pad}${label}:${this.printableCharComment(c.label)}`;
        if (c.body.statements.length > 0) {
          str += "\n" + this.generateBlock(c.body, indentLevel + 1);
        }
        return str;
      }
      default:
        return `${pad}// [unsupported statement: ${AstKind[node.kind]}]`;
    }
    return "";
  }

  /** ` // 'A'` when a case value is a printable ASCII character. */
  private printableCharComment(label: number | string): string {
    const value = Number(label);
    if (!Number.isInteger(value) || value < 0x20 || value > 0x7e) return "";
    const ch = String.fromCharCode(value);
    return ` // '${ch === "'" || ch === "\\" ? "\\" + ch : ch}'`;
  }

  private wrapBlockOrStmt(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    if (node.kind === AstKind.Block) {
      const inner = this.generateBlock(node as BlockNode, indentLevel + 1);
      return `{
${inner}${pad}}`;
    }
    // single statement wrapped in braces
    const inner = this.generateStatement(node, indentLevel + 1);
    return `{
${inner}
${pad}}`;
  }

  private stripTrailingSemicolon(s: string): string {
    return s.endsWith(";") ? s.slice(0, -1) : s;
  }

  private formatForIter(node: AstNode): string {
    // A sequence of per-iteration updates renders comma-joined.
    if (node.kind === AstKind.Block) {
      return (node as BlockNode).statements
        .map((stmt) => this.formatForIter(stmt))
        .join(", ");
    }
    // Pattern-match i = i + 1 / i = 1 + i -> i++ ; and i = i - 1 -> i--
    if (node.kind === AstKind.Assignment) {
      const n = node as AssignmentNode;
      if (
        (n.target as any).kind === AstKind.VarRef &&
        (n.value as any).kind === AstKind.Binary
      ) {
        const tname = (n.target as any).name as string;
        const be = n.value as BinaryExpr;
        const left = be.left as any;
        const right = be.right as any;
        const oneOnLeft = left && left.kind === AstKind.Const &&
          String(left.value) === "1" && right &&
          right.kind === AstKind.VarRef && right.name === tname;
        const oneOnRight = right && right.kind === AstKind.Const &&
          String(right.value) === "1" && left && left.kind === AstKind.VarRef &&
          left.name === tname;
        if (String(be.op) === "+" && !be.integer && !be.floating) {
          if (oneOnLeft || oneOnRight) return `${tname}++`;
        }
        if (String(be.op) === "-" && !be.integer && !be.floating) {
          if (oneOnRight) return `${tname}--`;
        }
      }
    }
    return this.stripTrailingSemicolon(this.generateStatement(node, 0));
  }

  /** Generate code for an expression at given indent level. */
  public generateExpression(node: AstNode, indentLevel: number): string {
    const literal = nullishKind(node);
    if (literal) {
      return literal === "null"
        ? this.nullPointerLiteral
        : "__reflow_undefined";
    }
    switch (node.kind) {
      case AstKind.Assignment:
        return "(" +
          this.stripTrailingSemicolon(this.renderStatement(node, 0)) + ")";
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") {
          const esc = this.escapeStringLiteralRaw(n.value);
          return `"${esc}"`;
        }
        if (n.typeInfo?.name === "float" || n.typeInfo?.name === "double") {
          const suffix = n.typeInfo.name === "float" ? "f" : "";
          if (Number.isNaN(n.value)) return "NAN";
          if (!Number.isFinite(n.value)) {
            return Number(n.value) < 0 ? "(-INFINITY)" : "INFINITY";
          }
          if (Object.is(n.value, -0)) return `-0.0${suffix}`;
          const value = String(n.value);
          return `${value}${/[.e]/i.test(value) ? "" : ".0"}${suffix}`;
        }
        // Packed-immediate ASCII (Swift/Rust short strings): the value
        // IS the bytes, so show the decoded text alongside.
        const ascii = n.asciiComment;
        if (typeof ascii === "string") {
          return `${n.value} /* "${ascii}" */`;
        }
        // A double constant loaded into an FP register: show its value.
        const flt = n.doubleLiteral;
        if (typeof flt === "string") {
          return `${n.value} /* ${flt} */`;
        }
        return this.integerLiteral(n) ?? `${n.value}`;
      }
      case AstKind.EnumConst: {
        const n = node as EnumConstExpr;
        return n.toString();
      }
      case AstKind.VarRef: {
        const n = node as VarRefExpr;
        const view = this.narrowView(n);
        return view
          ? `(uint${view}_t)${this.storageName(n)}`
          : this.storageName(n);
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        const object = n.arrow
          ? this.generateAccessBase(n.object, indentLevel)
          : renderCallCallee(
            n.object,
            (o) => this.generateExpression(o, indentLevel),
          );
        return `${object}${n.arrow ? "->" : "."}${n.member}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        let index = n.index;
        // A signed index is already promoted for subscripting. This
        // does not hold for unsigned storage or a narrower machine view.
        if (
          index instanceof BinaryExpr && index.op === BinaryOperator.SignExt &&
          index.left instanceof VarRefExpr && index.right instanceof ConstExpr
        ) {
          const type = typeShape(this.storageType(index.left));
          const scalar = type?.scalar;
          if (
            scalar?.category === "integer" && !scalar.unsigned &&
            !type?.pointerDepth && !type?.arraySuffix &&
            scalar.bits === index.right.value &&
            (index.left.integer?.bits ?? scalar.bits) >= scalar.bits
          ) {
            index = index.left;
          }
        }
        return `${this.generateAccessBase(n.array, indentLevel)}[${
          this.generateExpression(index, indentLevel)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        const machine = this.integerC.unary(n);
        if (machine !== undefined) return machine;
        if (String(n.op) === "&") {
          return `&${this.generateTarget(n.operand, indentLevel)}`;
        }
        return `(${n.op}${this.generateExpression(n.operand, indentLevel)})`;
      }
      case AstKind.Binary: {
        const n = withBitwiseHexLiterals(node as BinaryExpr);
        if (n.op === "==" || n.op === "!=") {
          const pointer = (v: ExprNode) =>
            typeShape(
              v instanceof VarRefExpr
                ? this.storageType(v) ?? v.typeInfo
                : v.typeInfo,
            )?.pointerDepth;
          const operand = nullPointer(n.right) && pointer(n.left)
            ? n.left
            : nullPointer(n.left) && pointer(n.right)
            ? n.right
            : undefined;
          if (operand) {
            return `(${
              this.generateExpression(operand, indentLevel)
            } ${n.op} ${this.nullPointerLiteral})`;
          }
        }
        const hardware = n.left instanceof MemExpr
          ? n.left.hardwareRegister
          : undefined;
        if (
          hardware && n.right instanceof ConstExpr &&
          [BinaryOperator.And, BinaryOperator.Or, BinaryOperator.Xor].includes(
            n.op,
          )
        ) {
          const value = Number(n.right.value);
          const all = 2 ** hardware.bits - 1;
          const field = hardware.fields.find((field) =>
            field.mask === value ||
            n.op === BinaryOperator.And && all - field.mask === value
          );
          if (field) {
            const name = `${hardware.name}_${field.name}_Msk`;
            this.hardwareDefinitions.set(
              name,
              `#define ${name} 0x${field.mask.toString(16)}u`,
            );
            const rhs = field.mask === value ? name : `~${name}`;
            return `(${
              this.generateExpression(n.left, indentLevel)
            } ${n.op} ${rhs})`;
          }
        }
        const machine = this.integerC.binary(n);
        if (machine !== undefined) return machine;
        const special = this.generateSpecialBinary(n, indentLevel);
        if (special !== undefined) return special;
        const bitwise = [
          BinaryOperator.And,
          BinaryOperator.Or,
          BinaryOperator.Xor,
        ].includes(n.op);
        const ordered = !n.floating && ["<", "<=", ">", ">="].includes(n.op);
        const operand = (value: ExprNode, original: ExprNode) => {
          if (
            !this.showCasts() && value === n.left &&
            (n.op === BinaryOperator.Shr || n.op === BinaryOperator.UShr) &&
            value instanceof CastExpr &&
            typeShape(value.toType)?.scalar?.unsigned
          ) {
            return `(${value.toType.name})${
              this.generateExpression(value.expr, indentLevel)
            }`;
          }
          if (n.floating && value instanceof ConstExpr) {
            const literal = value.doubleLiteral;
            if (literal !== undefined) return literal;
          }
          if (
            !this.showCasts() && isComparisonOperator(n.op) &&
            value instanceof CastExpr && value.expr instanceof VarRefExpr &&
            this.integerC.needsIntegerView(value, ordered)
          ) {
            return `(${value.toType.name})${
              this.generateExpression(value.expr, indentLevel)
            }`;
          }
          if (ordered && value instanceof VarRefExpr) {
            const view = this.narrowView(value);
            if (view) {
              const sign = value.typeInfo?.signed === false ? "uint" : "int";
              return `(${sign}${view}_t)${this.storageName(value)}`;
            }
          }
          if (bitwise) value = integerPredicate(value) ?? value;
          if (bitwise && original instanceof ConstExpr) {
            if (integerLimit(original, 32, true)) return this.unsignedMax(32);
            if (integerLimit(original, 64, true)) return this.unsignedMax(64);
          }
          return this.generateExpression(value, indentLevel);
        };
        const original = node as BinaryExpr;
        return `(${operand(n.left, original.left)} ${n.op} ${
          operand(n.right, original.right)
        })`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        const division = this.integerC.guardedDivision(n);
        if (division !== undefined) return division;
        // Preserve the selected pointer type even in a standalone expression
        // without the callee declaration or a definition of NULL.
        const arm = (value: ExprNode, other: ExprNode) => {
          if (
            value instanceof ConstExpr && nullPointer(value) &&
            other.typeInfo?.isPointer && n.typeInfo?.isPointer &&
            other.typeInfo.name === n.typeInfo.name &&
            /\*$/.test(n.typeInfo.name)
          ) {
            return this.nullPointerLiteral === "NULL"
              ? "(" + n.typeInfo.name + ")0"
              : this.nullPointerLiteral;
          }
          return this.generateExpression(value, indentLevel);
        };
        return `(${this.generateExpression(n.condition, indentLevel)} ? ${
          arm(n.whenTrue, n.whenFalse)
        } : ${arm(n.whenFalse, n.whenTrue)})`;
      }
      case AstKind.Call: {
        return this.generateCallExpression(node as CallExpr, indentLevel);
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        if (
          n.registerTruncation && n.address ||
          !n.requiredInC && !this.showCasts() &&
            !typeShape(n.toType)?.pointerDepth &&
            !(n.expr instanceof CallExpr && this.integerC.needsIntegerView(n))
        ) {
          return this.generateExpression(n.expr, indentLevel);
        }
        return `(${n.toType.name})${
          this.generateExpression(n.expr, indentLevel)
        }`;
      }
      case AstKind.Deref: {
        const n = node as MemExpr;
        if (n.symbol) return n.symbol;
        if (
          n.expr instanceof CallExpr && errnoAccessor(n.expr) &&
          (n.integer?.bits ?? n.typeInfo?.size) === 32 && !n.hardwareRegister
        ) return "errno";
        if (n.hardwareRegister) {
          const h = n.hardwareRegister;
          this.hardwareDefinitions.set(
            h.name,
            `#define ${h.name} (*(volatile uint${h.bits}_t *)0x${
              h.address.toString(16)
            })`,
          );
          return h.name;
        }
        const inner = this.generateExpression(n.expr, indentLevel);
        const bits = n.integer?.bits ?? n.typeInfo?.size ?? 0;
        if (![8, 16, 32, 64].includes(bits)) {
          return `*(${this.stripOuterParens(inner)})`;
        }
        const elementType =
          n.typeInfo?.size === bits && (n.typeInfo.name === "float" ||
              n.typeInfo.name === "double")
            ? n.typeInfo.name
            : `uint${bits}_t`;
        const indexed = this.cArrayViews
          ? indexedByteAddress(n.expr, bits / 8)
          : undefined;
        if (indexed) {
          return `((${elementType} *)${
            this.generatePointerAddress(indexed.base, indentLevel)
          })[${this.generateExpression(indexed.index, indentLevel)}]`;
        }
        const address = constantByteAddress(n.expr);
        if (
          this.cArrayViews && address &&
          !/^(?:0x[0-9a-f]+$|obj\.|global\.|str\.|section\.)/i.test(
            address.base.name,
          ) &&
          address.offset % (bits / 8) === 0
        ) {
          return `((${elementType} *)${
            this.generatePointerAddress(address.base, indentLevel)
          })[${address.offset / (bits / 8)}]`;
        }
        const bytes = this.cArrayViews && n.expr instanceof BinaryExpr
          ? this.byteAddress(n.expr)
          : n.expr;
        if (
          (bytes !== n.expr || !n.expr.typeInfo?.isPointer || n.expr.address ||
            n.expr instanceof BinaryExpr && n.expr.op === "+" &&
              n.expr.left instanceof VarRefExpr &&
              this.hasIntegerStorage(n.expr.left) &&
              n.expr.right instanceof VarRefExpr &&
              this.hasIntegerStorage(n.expr.right))
        ) {
          return `*((${elementType} *)(${
            this.stripOuterParens(
              this.generatePointerAddress(bytes, indentLevel),
            )
          }))`;
        }
        // Drop redundant parentheses: "*((a + b))" -> "*(a + b)"
        return `*(${this.stripOuterParens(inner)})`;
      }
      default:
        return "/* unsupported expr */";
    }
  }

  /** Compiled output must read the same part of a variable as the machine. */
  private narrowView(node: VarRefExpr): number | undefined {
    const bits = node.integer?.bits;
    if (!this.recompile || !bits || ![8, 16, 32].includes(bits)) return;
    const shape = typeShape(this.storageType(node) ?? node.typeInfo);
    return shape && !shape.pointerDepth && !shape.arraySuffix &&
        shape.scalar?.category === "integer" && shape.scalar.bits > bits
      ? bits
      : undefined;
  }

  private storageName({ name }: VarRefExpr): string {
    return /^(?:loc|global|str|sym|obj|reloc|fcn|aav)\./.test(name)
      ? this.cIdentifier(name)
      : name;
  }

  /** Storage that is written or whose address is taken has no value view. */
  private generateTarget(node: AstNode, indent: number): string {
    return node instanceof VarRefExpr
      ? this.storageName(node)
      : this.generateExpression(node, indent);
  }

  protected storageType(node: VarRefExpr): TypeInfo | string | undefined {
    return this.storageTypes.get(node.name);
  }

  protected hasIntegerStorage(node: VarRefExpr): boolean {
    const shape = typeShape(this.storageType(node));
    return shape?.pointerDepth === 0 && shape.scalar?.category === "integer";
  }

  // A reused register can have pointer type at this use but integer storage
  // in its declaration. Subscripts and arrows require a pointer either way.
  protected generateAccessBase(node: ExprNode, indent: number): string {
    if (
      node instanceof VarRefExpr && node.typeInfo &&
      typeShape(node.typeInfo)?.pointerDepth &&
      (this.hasIntegerStorage(node) ||
        this.recompile && typeShape(this.storageType(node))?.text === "void *")
    ) {
      const cast = new CastExpr(node.addrRange, node.typeInfo, node);
      return `(${this.generateExpression(cast, indent)})`;
    }
    // Like a call, [] and -> bind more tightly than a cast or dereference.
    return renderCallCallee(
      node,
      (base) => this.generateExpression(base, indent),
    );
  }

  protected integerPointer(value: string, type: string): string {
    return this.showCasts() ? `(${type})(uintptr_t)${value}` : value;
  }

  protected nullPointerLiteral = "NULL";

  // Comparisons and logical operators already yield zero or one.
  // Leave call arguments alone to preserve overload resolution.
  private storedValue(
    node: AstNode,
    type: TypeInfo | undefined,
    indent: number,
  ): string {
    const target = typeShape(type);
    if (target?.pointerDepth && nullPointer(node)) {
      return this.nullPointerLiteral;
    }
    if (target?.pointerDepth === 0 && target.scalar?.category === "boolean") {
      const bit = renderBoolean(
        node,
        (v) => this.generateExpression(v, indent),
      );
      if (bit !== undefined) return bit;
    }
    if (target?.pointerDepth === 0 && target.scalar?.category === "integer") {
      node = integerPredicate(node) ?? node;
    }
    return this.generateValue(node, type, indent);
  }

  protected generateValue(
    node: AstNode,
    type: TypeInfo | undefined,
    indent: number,
  ): string {
    const targetName = type?.name;
    const target = typeShape(type);
    const source = typeShape(
      this.recompile && node instanceof VarRefExpr
        ? this.storageType(node) ?? node.typeInfo
        : node.typeInfo,
    );
    // A W-register write truncates to 32 bits. When the destination
    // consumes precisely that width, its signedness determines the literal.
    if (
      node instanceof CastExpr && node.registerTruncation &&
      node.expr instanceof ConstExpr &&
      source?.scalar?.category === "integer" &&
      source.scalar.bits === 32 && !source.pointerDepth &&
      target?.scalar?.category === "integer" && target.scalar.bits === 32 &&
      !target.pointerDepth && typeof node.expr.value !== "string" &&
      exactInteger(node.expr.value) === 0xffffffffn
    ) {
      return this.integerLiteral(node.expr, type)!;
    }
    if (
      targetName && source?.pointerDepth && !target?.pointerDepth &&
      target?.scalar?.category === "integer"
    ) {
      const value = this.generateExpression(node, indent);
      const stackArray = node instanceof UnaryExpr && node.op === "&" &&
        node.operand instanceof VarRefExpr &&
        this.storageTypes.get(node.operand.name)?.isArray;
      return this.showCasts() || stackArray
        ? targetName === "uintptr_t"
          ? `(uintptr_t)${value}`
          : `(${targetName})(uintptr_t)${value}`
        : value;
    }
    if (targetName && target?.pointerDepth && node instanceof ExprNode) {
      // A word-aligned stack buffer can be passed to a byte-oriented API.
      if (
        this.showCasts() && target.pointerDepth === 1 &&
        target.scalar?.bits === 8 &&
        target.scalar.category === "integer" && source?.arraySuffix &&
        !source.pointerDepth && source.constFreeBase !== target.constFreeBase
      ) {
        return `(${targetName})${this.generateExpression(node, indent)}`;
      }
      // Plain char, signed char and unsigned char are distinct pointee
      // types even where the target gives them the same representation.
      if (
        this.recompile && target.pointerDepth === 1 &&
        target.scalar?.bits === 8 &&
        target.scalar.category !== "boolean" &&
        source?.pointerDepth === 1 && source.scalar?.bits === 8 &&
        source.constFreeBase !== target.constFreeBase
      ) return `(${targetName})${this.generateExpression(node, indent)}`;
      // A raw word load can feed a pointer parameter without participating
      // in address arithmetic. Its load width must stay unchanged.
      const integerAddress = node instanceof VarRefExpr
        ? this.hasIntegerStorage(node)
        : node instanceof MemExpr || node instanceof ArrayAccessExpr
        ? source?.pointerDepth === 0 && source.scalar?.category === "integer"
        : node.address && (node instanceof BinaryExpr ||
          node instanceof CastExpr && node.registerTruncation);
      if (integerAddress) {
        return this.integerPointer(
          this.generateExpression(node, indent),
          targetName,
        );
      }
    }
    if (
      node instanceof ExprNode && node.integer && !node.integer.signed &&
      target?.scalar?.category === "integer" &&
      target.scalar.bits > node.integer.bits &&
      [8, 16, 32].includes(node.integer.bits) && !source?.pointerDepth &&
      !(node instanceof ConstExpr)
    ) {
      const value = this.generateExpression(node, indent);
      return this.showCasts() ? `(uint${node.integer.bits}_t)${value}` : value;
    }
    return node instanceof ConstExpr
      ? this.integerLiteral(node, type) ?? this.generateExpression(node, indent)
      : this.generateExpression(node, indent);
  }

  // Raw memory addresses use byte offsets. Once a base has a pointer
  // declaration, C would scale a remaining displacement by the pointee
  // size again. Only convert bases in additions and subtractions, after
  // the simpler element access forms have been tried.
  private byteAddress(node: ExprNode): ExprNode {
    if (node instanceof VarRefExpr) {
      const type = typeShape(this.storageType(node) ?? node.typeInfo);
      if (
        !type?.pointerDepth ||
        type.pointerDepth === 1 && type.scalar?.bits === 8
      ) return node;
      const cast = new CastExpr(
        node.addrRange,
        new TypeInfo(
          "uintptr_t",
          node.address?.bits ?? node.typeInfo?.size ?? 64,
        ),
        node,
      );
      cast.requiredInC = true;
      return cast;
    }
    if (
      !(node instanceof BinaryExpr) || node.floating ||
      (node.op !== BinaryOperator.Add && node.op !== BinaryOperator.Sub)
    ) return node;
    const left = this.byteAddress(node.left),
      right = this.byteAddress(node.right);
    if (left === node.left && right === node.right) return node;
    return Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      left,
      right,
    });
  }

  private generatePointerAddress(node: ExprNode, indent: number): string {
    const value = this.generateExpression(node, indent);
    const storage = node instanceof VarRefExpr
      ? this.storageTypes.get(node.name)
      : undefined;
    const shape = typeShape(storage);
    const scalar = shape?.scalar;
    if (
      this.showCasts() && shape?.pointerDepth === 0 &&
      scalar?.category === "integer" &&
      scalar.bits > 0 && scalar.bits <= 32 && storage?.name !== "uintptr_t"
    ) {
      return `(uintptr_t)(uint${scalar.bits}_t)${value}`;
    }
    return value;
  }

  private integerLiteral(
    node: ConstExpr,
    expected?: TypeInfo,
  ): string | undefined {
    if (typeof node.value === "string") return undefined;
    const integer = exactInteger(node.value);
    if (integer === undefined) return undefined;
    if (
      node.integer?.bits === 128 &&
      (integer > 0xffffffffffffffffn || integer < -0x8000000000000000n)
    ) {
      const bits = BigInt.asUintN(128, integer);
      if (!this.showCasts()) return `0x${bits.toString(16)}`;
      return `(((__uint128_t)0x${
        (bits >> 64n).toString(16)
      }ULL << 64) | (__uint128_t)0x${
        (bits & 0xffffffffffffffffn).toString(16)
      }ULL)`;
    }
    const type = expected ?? node.typeInfo;
    const shape = typeShape(type);
    if (shape?.scalar?.category === "floating") {
      return undefined;
    }
    const bits = shape?.scalar?.bits ?? Number(type?.size);
    const hinted = formatHintedInteger(node.value, node.integerFormat);
    if (hinted) return hinted;
    if (
      shape?.scalar?.category === "integer" && !shape.pointerDepth &&
      !shape.arraySuffix && !type?.isPointer
    ) {
      const unsigned = !!shape.scalar.unsigned;
      const limit = integerLimit(node, bits, unsigned);
      if (limit) return this.integerLimitName(bits, unsigned, limit);
      // Only a known signed destination gives the raw pattern this
      // interpretation. A wider destination can represent it unchanged.
      if (
        expected && !unsigned && !node.address && !node.literalKind &&
        !node.typeInfo?.isPointer && !node.integerFormat &&
        [8, 16, 32, 64].includes(bits) && integer > 0n &&
        BigInt.asUintN(bits, integer) === integer
      ) {
        const signed = BigInt.asIntN(bits, integer);
        if (signed < 0n) {
          return signed === -(1n << BigInt(bits - 1))
            ? this.integerLimitName(bits, false, "MIN")
            : String(signed);
        }
      }
      if (expected && integer === 0xffffffffn && bits <= 32) {
        return unsigned ? this.unsignedMax(bits) : "-1";
      }
    }
    if (
      !shape?.pointerDepth && !type?.isPointer && integerLimit(node, 64, true)
    ) return this.unsignedMax(64);
    // Unsuffixed decimal literals have only signed candidates in C and
    // C++. An unsigned comparison still needs a representable literal.
    if (integer > 0x7fffffffffffffffn && integer <= 0xffffffffffffffffn) {
      return `${integer}ULL`;
    }
    return formatMemoryMappedInteger(node.value) ??
      (integer === 0xffffffffn ? this.unsignedMax(32) : undefined);
  }

  /**
   * Call-expression extension point for C-family renderers. Subclasses can
   * replace a language runtime call while inheriting every other C construct.
   */
  protected generateCallExpression(n: CallExpr, indentLevel: number): string {
    if (errnoAccessor(n)) return "(&errno)";
    // Preserve the compiler spelling even when demangling C++ symbols.
    if (
      n.callKind === "pure-intrinsic" &&
      n.func === "__builtin_thread_pointer" &&
      !n.callee && !n.receiver && !n.args.length
    ) return "__builtin_thread_pointer()";
    if (n.callKind === "unaligned-load" && n.args.length === 1) {
      const match = /^reflow_load(16|32|64)(le|be)$/.exec(n.func);
      if (match) {
        const bytes = Number(match[1]) / 8, type = "uint" + match[1] + "_t";
        // Byte accesses work even when host and target byte orders differ.
        const terms = Array.from({ length: bytes }, (_, i) => {
          const shift = 8 * (match[2] === "le" ? i : bytes - 1 - i);
          return "((" + type + ")p[" + i + "] << " + shift + ")";
        });
        this.integerC.helpers.set(
          n.func,
          "static inline " + type + " " + n.func +
            "(const uint8_t *p) {\n    return " + terms.join(" | ") + ";\n}",
        );
        return n.func + "(" + this.generateExpression(n.args[0], indentLevel) +
          ")";
      }
    }
    if (n.callKind === "esil-math") {
      this.integerC.helpers.set("math.h", "#include <math.h>");
      const body = esilMathHelpers.get(n.func);
      if (body) this.integerC.helpers.set(n.func, body);
    }
    if (
      n.callKind === "pure-intrinsic" &&
      ["__min", "__max", "__clamp", "__abs", "__absdiff"].includes(n.func)
    ) {
      const result = this.integerC.selection(n);
      if (result) return result;
    }
    if (
      n.callKind === "pure-intrinsic" &&
      (n.func === "__sat_add" || n.func === "__sat_sub")
    ) {
      const result = this.integerC.saturating(n);
      if (result) return result;
    }
    if (
      n.callKind === "pure-intrinsic" &&
      (n.func === "__overflow" || n.func === "__carry" || n.func === "__borrow")
    ) {
      const overflow = this.integerC.overflow(
        n.args[0],
        n.func === "__overflow",
      );
      if (overflow) return overflow;
    }
    const family = !n.callee && !this.storageTypes.has(n.func)
      ? formatCall(n.func)
      : undefined;
    const formatIndex = family?.input ? undefined : family?.index;
    const format = formatIndex === undefined ? undefined : n.args[formatIndex];
    const types =
      format instanceof ConstExpr && typeof format.value === "string"
        ? formatArguments(format.value)
        : undefined;
    // pdql may know more about a selected definition than the prototype
    // available during call recovery. Match direct calls by address only.
    const parameters = this.recompile && !n.callee && n.targetAddr !== undefined
      ? this.stream?.signatures.get(n.targetAddr)?.parameters
      : undefined;
    const hint = !this.recompile && n.syscall?.number === undefined &&
        n.args[0] instanceof VarRefExpr
      ? n.syscall?.numberHint
      : undefined;
    const args = n.args.map((a, index) => {
      // Trap and syscall vectors are instruction immediates. A vector
      // at the top of its range still denotes a number, not a type limit.
      if (
        n.callKind === "system-effect" && a instanceof ConstExpr &&
        /_(?:trap|syscall)$/.test(n.func) && !a.integerFormat &&
        (typeof a.value === "number" || typeof a.value === "bigint") &&
        Number.isSafeInteger(Number(a.value))
      ) return String(a.value);
      if (hint && index === 0) return String(hint.value);
      const argument = formatIndex === undefined
        ? undefined
        : types?.[index - formatIndex - 1];
      if (argument?.slot === FormatSlot.Double && a instanceof ConstExpr) {
        const literal = a.doubleLiteral;
        if (literal !== undefined) return literal;
        // A zeroing operation leaves no literal pool entry to decode.
        if (a.value === 0n || a.value === 0) {
          return Object.is(a.value, -0) ? "-0.0" : "0.0";
        }
      }
      const value = this.generateValue(
        a,
        parameters?.[index]?.type ?? n.parameterTypes?.[index],
        indentLevel,
      );
      // Unlike fixed parameters, varargs have no implicit conversion from a
      // recovered machine word to the type that printf reads.
      const type = argument?.integerType;
      if (
        !type || !this.showCasts() ||
        a instanceof CastExpr && a.requiredInC &&
          a.toType.name === type ||
        (a instanceof VarRefExpr &&
          this.storageTypes.get(a.name)?.name === type)
      ) return value;
      return `(${type})${value}`;
    }).join(", ");
    if (n.callee && n.untypedCallee) {
      const target = this.generateExpression(n.callee, indentLevel);
      const params = n.args.map((a) => a.typeInfo?.name || "uintptr_t").join(
        ", ",
      );
      return `((${
        n.typeInfo?.name ?? "int32_t"
      } (*)(${params}))(uintptr_t)${target})(${args})`;
    }
    if (n.callee) {
      return `${
        renderCallCallee(n.callee, (callee) =>
          this.generateExpression(callee, indentLevel))
      }(${args})`;
    }
    const jni = jniDispatchCallInfo(n.func);
    if (jni && n.args.length > 0) {
      const receiver = this.generateExpression(n.args[0], indentLevel);
      return `(*${receiver})->${jni.member}(${args})`;
    }
    // Indirect dispatch through a loaded function pointer (`blr x8`).
    if (this.storageTypes.has(n.func) || isRegisterCallTarget(n.func)) {
      const type = this.storageTypes.get(n.func);
      if (type && /\(\s*\*.*\)/.test(type.name)) return `${n.func}(${args})`;
      return `((${
        n.typeInfo?.name ?? "int32_t"
      } (*)())(uintptr_t)${n.func})(${args})`;
    }
    const note = hint ? `/* low ${hint.bits} bits only */ ` : "";
    return `${note}${this.cIdentifier(n.func)}(${args})`;
  }

  // The control statement already supplies the parentheses. Clang diagnoses
  // a second pair around an equality comparison with -Wparentheses-equality.
  private conditionText(node: ExprNode, indent: number): string {
    const text = this.generateExpression(node, indent);
    return this.standardHeaders && node instanceof BinaryExpr &&
        isComparisonOperator(node.op)
      ? this.stripOuterParens(text)
      : text;
  }

  /** Remove one level of parentheses when they wrap the whole expression. */
  private stripOuterParens(text: string): string {
    if (!text.startsWith("(") || !text.endsWith(")")) return text;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") {
        depth--;
        if (depth === 0 && i !== text.length - 1) return text;
      }
    }
    return text.slice(1, -1);
  }

  protected cIdentifier(name: string): string {
    if (this.humanizeSymbols) return symbolToCIdentifier(name);
    // Plain form: strip r2 flag prefixes and fold to a valid identifier.
    let result = name
      .replace(/^(?:sym\.imp\.|sym\.|dbg\.|imp\.)/, "")
      .replace(/[^A-Za-z0-9_]/g, "_");
    if (!/^[A-Za-z_]/.test(result)) result = `_${result}`;
    return result || "unnamed";
  }

  /**
   * Render ESIL-derived operators (sign-extend, signed div/mod, arithmetic
   * shift, rotates) as valid C instead of printing their raw op token.
   * Returns undefined for regular infix operators.
   */
  private generateSpecialBinary(
    n: BinaryExpr,
    indentLevel: number,
  ): string | undefined {
    const op = String(n.op);
    const left = () => this.generateExpression(n.left, indentLevel);
    const right = () => this.generateExpression(n.right, indentLevel);
    // `x + -8` reads better as `x - 8` (common for stack slots at fp - N).
    if (op === "+" || op === "-") {
      const r = n.right as any;
      if (
        r && r.kind === AstKind.Const && typeof r.value === "number" &&
        r.value < 0
      ) {
        const flipped = op === "+" ? "-" : "+";
        return `(${left()} ${flipped} ${-r.value})`;
      }
    }
    // ESIL evaluates at a fixed width, so ARM loads and masks leave
    // `x & 0xffffffff`, `x | 0` and `x >> 0` behind. Each is value neutral
    // at the operand's own width; drop them for readable output.
    const constantOf = (expression: any): bigint | undefined =>
      expression && expression.kind === AstKind.Const &&
        typeof expression.value !== "string"
        ? exactInteger(expression.value)
        : undefined;
    const widthOf = (expression: any): number | undefined => {
      const width = expression?.integer?.bits ??
        typeShape(expression?.typeInfo)?.scalar?.bits;
      return typeof width === "number" && width > 0 && width <= 64
        ? width
        : undefined;
    };
    const allOnes = (bits: number): bigint => (1n << BigInt(bits)) - 1n;
    const rightConstant = constantOf(n.right);
    const leftConstant = constantOf(n.left);
    if (op === BinaryOperator.And) {
      const leftWidth = widthOf(n.left);
      const rightWidth = widthOf(n.right);
      if (
        rightConstant !== undefined && leftWidth !== undefined &&
        rightConstant === allOnes(leftWidth)
      ) return left();
      if (
        leftConstant !== undefined && rightWidth !== undefined &&
        leftConstant === allOnes(rightWidth)
      ) return right();
    }
    if (
      (op === BinaryOperator.Or || op === BinaryOperator.Xor) &&
      (rightConstant === 0n || leftConstant === 0n)
    ) {
      return rightConstant === 0n ? left() : right();
    }
    if (
      (op === BinaryOperator.Shl || op === BinaryOperator.Shr ||
        op === BinaryOperator.UShr) && rightConstant === 0n
    ) {
      return left();
    }
    const cast = (type: string, value: string) =>
      this.showCasts() ? `(${type})${value}` : value;
    switch (op) {
      case BinaryOperator.SignExt: {
        // right operand is the source bit width
        const r = n.right as any;
        const w = r && r.kind === AstKind.Const && typeof r.value === "number"
          ? r.value
          : undefined;
        if (w === 8 || w === 16 || w === 32 || w === 64) {
          if (!this.showCasts()) return `(int${w}_t)${left()}`;
          const value = w === 64 ? left() : cast(`int${w}_t`, left());
          return `(${cast("int64_t", value)})`;
        }
        // explicit shift-based sign extension for unusual widths
        return `(${
          cast("int64_t", left())
        } << (64 - ${right()}) >> (64 - ${right()}))`;
      }
      case BinaryOperator.SDiv:
        return `(${cast("int64_t", left())} / ${cast("int64_t", right())})`;
      case BinaryOperator.SMod:
        return `(${cast("int64_t", left())} % ${cast("int64_t", right())})`;
      case BinaryOperator.Sar:
        return `(${cast("int64_t", left())} >> ${right()})`;
      case BinaryOperator.RotR:
        return `((${left()} >> ${right()}) | (${left()} << (64 - ${right()})))`;
      case BinaryOperator.RotL:
        return `((${left()} << ${right()}) | (${left()} >> (64 - ${right()})))`;
      default:
        return undefined;
    }
  }

  /** Escape string for safe C literal emission. */
  private escapeStringLiteralRaw(s: string): string {
    return s
      .replace(/\\/g, "\\\\")
      .replace(/\"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
  }
}
