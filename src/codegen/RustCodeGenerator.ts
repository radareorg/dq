import { wrappingArithmetic } from "../ast/Integer.ts";
import { renderBoolean } from "./BooleanLiterals.ts";
import { namedIntegerLimit } from "./IntegerLimits.ts";
import type { CodeGenerator } from "./codegen.ts";
import { renderCallCallee } from "./codegen.ts";
import { functionAttributeNotes } from "./FunctionAttributes.ts";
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
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  booleanValue,
  isBooleanShaped,
  nullPointer,
} from "../ast/Condition.ts";
import {
  hasLoopContinue,
  localFacts,
  statementSequence,
} from "../ast/AstTraversal.ts";
import {
  rustIdentifier,
  rustSourceType,
  rustStringLiteral,
  rustSymbolName,
} from "../semantics/RustTypes.ts";

/** Rust syntax over the shared AST; unresolved machine operations stay visible. */
export class RustCodeGenerator implements CodeGenerator {
  private currentCrate = "";
  private continueLabel?: string;
  private breakLabel?: string;
  private returnType = "()";
  private variableTypes = new Map<string, string>();
  constructor(private humanizeSymbols = true, readonly recompile = false) {}

  private symbol(raw: string): string {
    let name = this.humanizeSymbols ? rustSymbolName(raw) : raw;
    if (this.currentCrate && name.startsWith(this.currentCrate + "::")) {
      name = name.slice(this.currentCrate.length + 2);
    }
    return rustIdentifier(name);
  }

  generateFunction(fn: FunctionNode): string {
    const path = rustSymbolName(fn.name);
    this.currentCrate = path.includes("::") ? path.split("::")[0] : "";
    const sig = fn.signature;
    const ret = fn.attributes.noreturn || fn.summary?.doesNotReturn
      ? "!"
      : rustSourceType(sig.returnType);
    this.returnType = ret;
    this.variableTypes.clear();
    for (const p of sig.parameters) {
      this.variableTypes.set(p.name, rustSourceType(p.type));
    }
    const { assigned, declarations } = localFacts(fn.body);
    for (const node of declarations.values()) {
      this.variableTypes.set(node.name, rustSourceType(node.typeInfo));
    }
    const parameters = sig.parameters.map((p) =>
      `${assigned.has(p.name) ? "mut " : ""}${rustIdentifier(p.name)}: ${
        rustSourceType(p.type)
      }`
    ).join(", ");
    const notes = [
      functionAttributeNotes(fn, ["noreturn", "inline", "static"]),
      fn.rust?.external === true
        ? "external linkage"
        : fn.rust?.external === false
        ? "internal linkage"
        : "",
      fn.rust?.nocall ? "nonstandard calling convention" : "",
    ].filter(Boolean).join(", ");
    const visibility = fn.rust?.access === "public" ? "pub " : "";
    return (fn.attributes.inline ? "#[inline]\n" : "") +
      `${visibility}fn ${this.symbol(fn.name)}(${parameters})${
        ret === "()" ? "" : ` -> ${ret}`
      } {${notes ? ` // ${notes}` : ""}\n${this.generateBlock(fn.body, 1)}}\n`;
  }

  generateBlock(block: BlockNode, indentLevel: number): string {
    return block.statements.map((s) =>
      this.generateStatement(s, indentLevel) + "\n"
    ).join("");
  }

  generateStatement(node: AstNode, level: number): string {
    const pad = "    ".repeat(level);
    switch (node.kind) {
      case AstKind.Block: {
        const block = node as BlockNode;
        const label = block.breakLabel ? "'" + block.breakLabel + ": " : "";
        return `${pad}${label}{\n${
          this.generateBlock(block, level + 1)
        }${pad}}`;
      }
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const initial = n.initializer
          ? ` = ${
            this.coerce(
              n.initializer as ExprNode,
              rustSourceType(n.typeInfo),
            )
          }`
          : "";
        return `${pad}let mut ${rustIdentifier(n.name)}: ${
          rustSourceType(n.typeInfo)
        }${initial};`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        const value = this.coerce(
          n.value as ExprNode,
          this.expressionType(n.target as ExprNode),
        );
        if (n.target instanceof MemExpr) {
          const pointer = this.generateExpression(n.target.expr);
          const type = rustSourceType(n.target.typeInfo);
          return `${pad}unsafe { *(${pointer} as *mut ${type}) = ${value}; }`;
        }
        return `${pad}${
          this.generateExpression(n.target as ExprNode)
        } = ${value};`;
      }
      case AstKind.ExprStmt:
        return `${pad}${this.generateExpression((node as ExprStmtNode).expr)};`;
      case AstKind.Return: {
        const n = node as ReturnNode;
        const value = n.expr
          ? this.coerce(n.expr as ExprNode, this.returnType)
          : "";
        return `${pad}return${value ? " " + value : ""};`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        return `${pad}if ${this.condition(n.condition as ExprNode)} {\n${
          this.generateBlock(n.thenBlock, level + 1)
        }${pad}}${
          n.elseBlock
            ? ` else {\n${this.generateBlock(n.elseBlock, level + 1)}${pad}}`
            : ""
        }`;
      }
      case AstKind.Loop:
        return this.loop(node as LoopNode, level);
      case AstKind.Switch:
        return this.match(node as SwitchNode, level);
      case AstKind.Break: {
        const label = (node as BreakNode).loopLabel ?? this.breakLabel;
        return `${pad}break${label ? ` '${label}` : ""};`;
      }
      case AstKind.Continue:
        return `${pad}${
          this.continueLabel ? `break '${this.continueLabel}` : "continue"
        };`;
      case AstKind.Label:
        return `${pad}// ${(node as LabelNode).name}:`;
      case AstKind.Goto:
        return `${pad}unimplemented!(${
          rustStringLiteral(`goto ${(node as GotoNode).label}`)
        });`;
      default:
        return `${pad}unimplemented!(${
          rustStringLiteral(AstKind[node.kind])
        });`;
    }
  }

  private loop(n: LoopNode, level: number): string {
    const pad = "    ".repeat(level);
    const outer = this.continueLabel;
    const outerBreak = this.breakLabel;
    this.continueLabel = undefined;
    this.breakLabel = undefined;
    try {
      if (n.loopType === LoopType.ForIn) {
        return `${pad}for ${this.generateExpression(n.iterationVariable!)} in ${
          this.generateExpression(n.iterable!)
        } {\n${this.generateBlock(n.body, level + 1)}${pad}}`;
      }
      const statements: string[] = [];
      if (n.loopType === LoopType.For && n.init) {
        statements.push(this.generateStatement(n.init, level));
      }
      const condition = n.condition
        ? this.condition(n.condition as ExprNode)
        : "true";
      const iteration = statementSequence(n.iter);
      const needsLabel =
        (n.loopType === LoopType.DoWhile || iteration.length > 0) &&
        hasLoopContinue(n.body);
      this.continueLabel = needsLabel ? "iteration" : undefined;
      let body = needsLabel
        ? `${pad}    'iteration: {\n${
          this.generateBlock(n.body, level + 2)
        }${pad}    }\n`
        : this.generateBlock(n.body, level + 1);
      this.continueLabel = undefined;
      body += iteration.map((s) => this.generateStatement(s, level + 1) + "\n")
        .join("");
      if (n.loopType === LoopType.DoWhile) {
        body += `${pad}    if !(${condition}) { break; }\n`;
      }
      const header = n.loopType === LoopType.DoWhile
        ? "loop"
        : `while ${condition}`;
      statements.push(`${pad}${header} {\n${body}${pad}}`);
      return statements.join("\n");
    } finally {
      this.continueLabel = outer;
      this.breakLabel = outerBreak;
    }
  }

  private match(n: SwitchNode, level: number): string {
    const pad = "    ".repeat(level);
    const previous = this.breakLabel;
    this.breakLabel = "switch_exit";
    try {
      let text = `${pad}match ${this.generateExpression(n.expr)} {\n`;
      for (let i = 0; i < n.cases.length; i++) {
        const arm = n.cases[i];
        const label = arm.label === "default" ? "_" : String(arm.label);
        const statements = [...arm.body.statements];
        let j = i;
        while (j + 1 < n.cases.length && !this.terminates(statements.at(-1))) {
          statements.push(...n.cases[++j].body.statements);
        }
        const last = statements.at(-1);
        if (last instanceof BreakNode && !last.loopLabel) statements.pop();
        text += `${pad}    ${label} => {\n${
          this.generateBlock(
            new BlockNode(arm.addrRange, statements),
            level + 2,
          )
        }${pad}    },\n`;
      }
      if (!n.cases.some((c) => c.label === "default")) {
        text += `${pad}    _ => {},\n`;
      }
      return `${pad}'switch_exit: {\n${text}${pad}}\n${pad}}`;
    } finally {
      this.breakLabel = previous;
    }
  }

  private terminates(node?: AstNode): boolean {
    return !!node &&
      [
        AstKind.Break,
        AstKind.Return,
        AstKind.Continue,
        AstKind.Throw,
        AstKind.Goto,
      ].includes(node.kind);
  }

  private condition(expr: ExprNode): string {
    const text = this.generateExpression(expr);
    return isBooleanShaped(expr) || expr.typeInfo?.name === "bool"
      ? text
      : `(${text} != 0)`;
  }

  private expressionType(node: ExprNode): string | undefined {
    const declared = node instanceof VarRefExpr
      ? this.variableTypes.get(node.name)
      : undefined;
    return declared ?? (node.typeInfo && rustSourceType(node.typeInfo));
  }

  private cast(node: CastExpr, operand: boolean) {
    const type = rustSourceType(node.toType);
    const value = this.generateExpression(node.expr);
    if (this.expressionType(node.expr) === type) return value;
    return operand ? `(${value} as ${type})` : `${value} as ${type}`;
  }

  private coerce(node: ExprNode, expected?: string, operand = false): string {
    if (expected?.startsWith("*") && nullPointer(node)) {
      return expected.startsWith("*mut ")
        ? "core::ptr::null_mut()"
        : "core::ptr::null()";
    }
    if (expected === "bool") {
      const bit = renderBoolean(node, (v) => this.condition(v));
      if (bit !== undefined) return bit;
    }
    if (
      node instanceof ConstExpr && typeof node.value === "string" &&
      (expected === "*const i8" || expected === "*const u8")
    ) {
      const literal = rustStringLiteral(
        node.value.endsWith("\0") ? node.value : node.value + "\0",
      );
      return `${literal}.as_ptr() as ${expected}`;
    }
    const text = node instanceof CastExpr
      ? this.cast(node, operand)
      : this.generateExpression(node);
    const actual = this.expressionType(node);
    if (
      !expected || !actual || expected === actual ||
      node instanceof ConstExpr && typeof node.value !== "string"
    ) return text;
    const scalar = (type: string) =>
      /^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64)|\*(?:const|mut) .+)$/.test(
        type,
      );
    if (!scalar(expected) || !scalar(actual)) return text;
    const cast = `${text} as ${expected}`;
    return operand ? `(${cast})` : cast;
  }

  generateExpression(node: ExprNode): string {
    const literal = nullishKind(node);
    if (literal) return literal === "null" ? "None" : "__reflow_undefined";
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") return rustStringLiteral(n.value);
        const bit = n.typeInfo?.name === "bool" ? booleanValue(n) : undefined;
        if (bit !== undefined) return String(bit);
        return namedIntegerLimit(n, rustSourceType(n.typeInfo), "rust") ??
          String(n.value);
      }
      case AstKind.VarRef:
        return this.symbol((node as VarRefExpr).name);
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        const leftType = this.expressionType(n.left),
          rightType = this.expressionType(n.right);
        if (["==", "!="].includes(n.op)) {
          const pointer = leftType?.startsWith("*") && nullPointer(n.right)
            ? n.left
            : rightType?.startsWith("*") && nullPointer(n.left)
            ? n.right
            : undefined;
          if (pointer) {
            return `${n.op === "!=" ? "!" : ""}${
              this.generateExpression(pointer)
            }.is_null()`;
          }
        }
        if (n.op === "&&" || n.op === "||") {
          return `(${this.condition(n.left)} ${n.op} ${
            this.condition(n.right)
          })`;
        }
        const integers = [this.expressionType(n), leftType, rightType].filter((
          t,
        ): t is string => !!t && /^[iu](?:8|16|32|64|128)$/.test(t));
        const common = integers.reduce<string | undefined>(
          (a, b) => !a || Number(b.slice(1)) > Number(a.slice(1)) ? b : a,
          undefined,
        );
        const left = this.coerce(n.left, common, true),
          right = this.coerce(n.right, common, true);
        const width = n.left.typeInfo?.size || n.typeInfo?.size || 64;
        if (n.op === "rol" || n.op === "ror") {
          return `(${left}).${
            n.op === "rol" ? "rotate_left" : "rotate_right"
          }(${right} as u32)`;
        }
        if (n.op === "signext") {
          return `(((${left} as i${width}) << (${width} - (${right} as u32))) >> (${width} - (${right} as u32)))`;
        }
        if (n.op === ">>>" || n.op === "asr") {
          return `((${left} as ${
            n.op === "asr" ? "i" : "u"
          }${width}) >> ${right})`;
        }
        if (n.op === "~/" || n.op === "~%") {
          return `((${left} as i${width}) ${
            n.op === "~/" ? "/" : "%"
          } (${right} as i${width}))`;
        }
        const wrap = wrappingArithmetic(n, this.recompile);
        if (wrap && (common || n.wrapsInteger)) {
          const method = {
            "+": "wrapping_add",
            "-": "wrapping_sub",
            "*": "wrapping_mul",
          }[wrap];
          const receiver = n.left instanceof ConstExpr && common
            ? `(${left} as ${common})`
            : n.left instanceof VarRefExpr || n.left instanceof CallExpr
            ? left
            : `(${left})`;
          return `${receiver}.${method}(${right})`;
        }
        const op = n.op === "===" ? "==" : n.op === "!==" ? "!=" : n.op;
        return `(${left} ${op} ${right})`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        if (n.op === "!") return `(!(${this.condition(n.operand)}))`;
        const op = String(n.op) === "~" ? "!" : n.op;
        return `(${op}${this.generateExpression(n.operand)})`;
      }
      case AstKind.Deref: {
        const n = node as MemExpr;
        return `unsafe { *(${this.generateExpression(n.expr)} as *const ${
          rustSourceType(n.typeInfo)
        }) }`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        if (n.callKind === "rust-try" && n.args.length === 1) {
          return this.generateExpression(n.args[0]) + "?";
        }
        const target = n.callee
          ? renderCallCallee(n.callee, (e) => this.generateExpression(e))
          : /^(?:rust-intrinsic|rust-unsafe-intrinsic)$/.test(
              n.callKind ?? "",
            ) &&
              /^(?:core::ptr::read_unaligned|core::num::NonZero::new|u(?:16|32|64)::from_(?:le|be))$/
                .test(n.func)
          ? n.func
          : /^(?:print|println|eprint|eprintln)!$/.test(n.func)
          ? n.func
          : this.symbol(n.func);
        const call = `${target}(${
          n.args.map((a, i) =>
            this.coerce(
              a,
              n.parameterTypes?.[i]
                ? rustSourceType(n.parameterTypes[i])
                : undefined,
            )
          ).join(", ")
        })`;
        return ["extern", "rust-unsafe-intrinsic"].includes(n.callKind ?? "")
          ? `unsafe { ${call} }`
          : call;
      }
      case AstKind.Cast:
        return this.cast(node as CastExpr, true);
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        return `(if ${this.condition(n.condition)} { ${
          this.generateExpression(n.whenTrue)
        } } else { ${this.generateExpression(n.whenFalse)} })`;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        return `${this.generateExpression(n.object)}.${
          rustIdentifier(n.member)
        }`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        if (this.expressionType(n.array)?.startsWith("*")) {
          return `unsafe { *(${this.generateExpression(n.array)}).offset(${
            this.generateExpression(n.index)
          } as isize) }`;
        }
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        } as usize]`;
      }
      default:
        return `unimplemented!(${rustStringLiteral(AstKind[node.kind])})`;
    }
  }
}
