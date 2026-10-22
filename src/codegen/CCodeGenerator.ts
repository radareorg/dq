// src/codegen/CCodeGenerator.ts
// -----------------------------------------------------------------------------
// Default C backend for the CodeGenerator interface.
// Traverses the high-level AST and emits properly formatted C code
// (indentation, braces, semicolons), handling all statement and expression kinds.
// -----------------------------------------------------------------------------

import { CodeGenerator, renderCallCallee } from "./codegen.ts";
import { formatHintedInteger } from "../ir/IntegerFormat.ts";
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
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, FunctionType, TypeDescriptor } from "../ir/IRTypes.ts";
import { jniDispatchCallInfo } from "../semantics/JNI.ts";

/** Marker prefixed to statements while line addresses are tracked. */
const ADDR_TAG = /\x01([0-9a-f]+)\x02/;
const ADDR_TAGS = /\x01[0-9a-f]+\x02/g;

export class CCodeGenerator implements CodeGenerator {
  private indentSize = 4;
  /**
   * Set while generateFunctionWithLineAddrs runs: every rendered statement
   * is prefixed with an invisible marker naming its start address, so the
   * per-line addresses survive the string concatenation of nested blocks.
   */
  private tagAddrs = false;
  /** When true, clean demangled Swift/C++ names; else strip + sanitize. */
  constructor(private humanizeSymbols = false) {}

  generateFunction(fn: FunctionNode): string {
    // Signature
    const sig = fn.signature as FunctionType;
    const retType = sig.returnType.name;
    const params = sig.parameters
      .map((p) => this.parameterDeclaration(p.type.name, p.name))
      .join(", ");
    let out = `${retType} ${this.cIdentifier(fn.name)}(${params}) {\n`;

    // Body
    out += this.generateBlock(fn.body, 1);

    out += `}\n`;
    return out;
  }

  protected parameterDeclaration(type: string, name: string): string {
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
  ): { code: string; addrs: Array<number | undefined> } {
    this.tagAddrs = true;
    let code: string;
    try {
      code = this.generateFunction(fn);
    } finally {
      this.tagAddrs = false;
    }
    const [start, end] = fn.addrRange;
    const lines = code.replace(/\n$/, "").split("\n");
    const addrs = lines.map((line, i) => {
      const tag = ADDR_TAG.exec(line);
      if (!tag) {
        return i === 0 || i === lines.length - 1
          ? start || undefined
          : undefined;
      }
      const addr = parseInt(tag[1], 16);
      return addr >= start && addr < end ? addr : undefined;
    });
    const clean = lines.map((line) => line.replace(ADDR_TAGS, ""));
    return { code: clean.join("\n") + "\n", addrs };
  }

  private addrTag(node: AstNode): string {
    const addr = node.addrRange?.[0];
    return this.tagAddrs && addr ? `\x01${addr.toString(16)}\x02` : "";
  }

  /** Generate code for a block of statements at given indent level. */
  public generateBlock(block: BlockNode, indentLevel: number): string {
    let out = "";
    for (const stmt of block.statements) {
      // A statement that renders to nothing (e.g. a dropped `this = this`
      // spill in the C++ backend) must not leave a blank line behind.
      const rendered = this.generateStatement(stmt, indentLevel);
      if (rendered === "") continue;
      out += rendered + "\n";
    }
    return out;
  }

  /** Generate code for a single statement at given indent level. */
  public generateStatement(node: AstNode, indentLevel: number): string {
    const out = this.renderStatement(node, indentLevel);
    return out === "" ? out : this.addrTag(node) + out;
  }

  /** Statement rendering proper; subclasses override this, not the above. */
  protected renderStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indentSize);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const init = n.initializer
          ? ` = ${this.generateExpression(n.initializer, indentLevel)}`
          : "";
        return `${pad}${
          this.parameterDeclaration(n.typeDesc.name, n.name)
        }${init};`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        const expr = n.expr
          ? " " + this.generateExpression(n.expr, indentLevel)
          : "";
        return `${pad}return${expr};`;
      }
      case AstKind.Break:
        return `${pad}break;`;
      case AstKind.Continue:
        return `${pad}continue;`;
      case AstKind.Label: {
        const n = node as LabelNode;
        return `${pad}${n.name}:`;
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
        return `${pad}${this.generateExpression(n.target, indentLevel)} = ${
          this.generateExpression(n.value, indentLevel)
        };`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        let str = `${pad}if (${
          this.generateExpression(n.condition, indentLevel)
        }) `;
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
          case LoopType.While:
            return `${pad}while (${
              this.generateExpression(n.condition!, indentLevel)
            }) ${
              this.wrapBlockOrStmt(
                n.body,
                indentLevel,
              )
            }`;
          case LoopType.DoWhile:
            return `${pad}do ${
              this.wrapBlockOrStmt(n.body, indentLevel)
            } while (${
              this.generateExpression(
                n.condition!,
                indentLevel,
              )
            });`;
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
        if (String(be.op) === "+") {
          if (oneOnLeft || oneOnRight) return `${tname}++`;
        }
        if (String(be.op) === "-") {
          if (oneOnRight) return `${tname}--`;
        }
      }
    }
    return this.stripTrailingSemicolon(this.generateStatement(node, 0));
  }

  /** Generate code for an expression at given indent level. */
  public generateExpression(node: AstNode, indentLevel: number): string {
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") {
          const esc = this.escapeStringLiteralRaw(n.value);
          return `"${esc}"`;
        }
        // Packed-immediate ASCII (Swift/Rust short strings): the value
        // IS the bytes, so show the decoded text alongside.
        const ascii = (n as any).asciiComment;
        if (typeof ascii === "string") {
          return `${n.value} /* "${ascii}" */`;
        }
        // A double constant loaded into an FP register: show its value.
        const flt = (n as any).floatComment;
        if (typeof flt === "string") {
          return `${n.value} /* ${flt} */`;
        }
        return formatHintedInteger(n.value, n.integerFormat) ?? `${n.value}`;
      }
      case AstKind.EnumConst: {
        const n = node as EnumConstExpr;
        return n.toString();
      }
      case AstKind.VarRef: {
        const n = node as VarRefExpr;
        return n.name;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        const sep = (n as any).arrow ? "->" : ".";
        return `${
          this.generateExpression(n.object, indentLevel)
        }${sep}${n.member}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array, indentLevel)}[${
          this.generateExpression(
            n.index,
            indentLevel,
          )
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        if (String(n.op) === "&") {
          return `&${this.generateExpression(n.operand, indentLevel)}`;
        }
        return `(${n.op}${this.generateExpression(n.operand, indentLevel)})`;
      }
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        const special = this.generateSpecialBinary(n, indentLevel);
        if (special !== undefined) return special;
        return `(${this.generateExpression(n.left, indentLevel)} ${n.op} ${
          this.generateExpression(
            n.right,
            indentLevel,
          )
        })`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        return `(${this.generateExpression(n.condition, indentLevel)} ? ${
          this.generateExpression(n.whenTrue, indentLevel)
        } : ${this.generateExpression(n.whenFalse, indentLevel)})`;
      }
      case AstKind.Call: {
        return this.generateCallExpression(node as CallExpr, indentLevel);
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        return `(${n.toType.name})${
          this.generateExpression(n.expr, indentLevel)
        }`;
      }
      case AstKind.Deref: {
        const n = node as MemExpr;
        const inner = this.generateExpression(n.expr, indentLevel);
        // Drop redundant parentheses: "*((a + b))" -> "*(a + b)"
        return `*(${this.stripOuterParens(inner)})`;
      }
      default:
        return "/* unsupported expr */";
    }
  }

  /**
   * Call-expression extension point for C-family renderers. Subclasses can
   * replace a language runtime call while inheriting every other C construct.
   */
  protected generateCallExpression(n: CallExpr, indentLevel: number): string {
    const args = n.args.map((a) => this.generateExpression(a, indentLevel))
      .join(", ");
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
    if (isRegisterCallTarget(n.func)) return `(*${n.func})(${args})`;
    return `${this.cIdentifier(n.func)}(${args})`;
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
    switch (op) {
      case BinaryOperator.SignExt: {
        // right operand is the source bit width
        const r = n.right as any;
        const w = r && r.kind === AstKind.Const && typeof r.value === "number"
          ? r.value
          : undefined;
        if (w === 8) return `((int64_t)(int8_t)${left()})`;
        if (w === 16) return `((int64_t)(int16_t)${left()})`;
        if (w === 32) return `((int64_t)(int32_t)${left()})`;
        if (w === 64) return `((int64_t)${left()})`;
        // explicit shift-based sign extension for unusual widths
        return `((int64_t)${left()} << (64 - ${right()}) >> (64 - ${right()}))`;
      }
      case BinaryOperator.SDiv:
        return `((int64_t)${left()} / (int64_t)${right()})`;
      case BinaryOperator.SMod:
        return `((int64_t)${left()} % (int64_t)${right()})`;
      case BinaryOperator.Sar:
        return `((int64_t)${left()} >> ${right()})`;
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
