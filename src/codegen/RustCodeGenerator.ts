import type { CodeGenerator } from "./codegen.ts";
import { renderCallCallee } from "./codegen.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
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
  ReturnNode,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import { walkAst } from "../ast/AstTraversal.ts";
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
  private returnsBool = false;
  constructor(private humanizeSymbols = true) {}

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
    const ret = rustSourceType(sig.returnType.name);
    this.returnsBool = ret === "bool";
    const assigned = new Set<string>();
    walkAst(fn.body, (node) => {
      if (node instanceof AssignmentNode && node.target instanceof VarRefExpr) {
        assigned.add(node.target.name);
      }
    });
    const parameters = sig.parameters.map((p) =>
      `${assigned.has(p.name) ? "mut " : ""}${rustIdentifier(p.name)}: ${
        rustSourceType(p.type.name)
      }`
    ).join(", ");
    return `fn ${this.symbol(fn.name)}(${parameters})${
      ret === "()" ? "" : ` -> ${ret}`
    } {\n${this.generateBlock(fn.body, 1)}}\n`;
  }

  generateBlock(block: BlockNode, indentLevel: number): string {
    return block.statements.map((s) =>
      this.generateStatement(s, indentLevel) + "\n"
    ).join("");
  }

  generateStatement(node: AstNode, level: number): string {
    const pad = "    ".repeat(level);
    switch (node.kind) {
      case AstKind.Block:
        return `${pad}{\n${
          this.generateBlock(node as BlockNode, level + 1)
        }${pad}}`;
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const initial = n.initializer
          ? ` = ${this.generateExpression(n.initializer as ExprNode)}`
          : "";
        return `${pad}let mut ${rustIdentifier(n.name)}: ${
          rustSourceType(n.typeDesc?.name)
        }${initial};`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        const value = this.generateExpression(n.value as ExprNode);
        if (n.target instanceof MemExpr) {
          const pointer = this.generateExpression(n.target.expr);
          const type = rustSourceType(n.target.typeInfo?.name);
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
        let value = n.expr ? this.generateExpression(n.expr as ExprNode) : "";
        if (
          this.returnsBool && n.expr instanceof ConstExpr &&
          [0, 1].includes(n.expr.value as number)
        ) value = String(n.expr.value === 1);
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
      case AstKind.Break:
        return `${pad}break${this.breakLabel ? ` '${this.breakLabel}` : ""};`;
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
      const iteration = n.iter
        ? n.iter instanceof BlockNode ? n.iter.statements : [n.iter]
        : [];
      const hasContinue = (root: AstNode): boolean => {
        if (root instanceof LoopNode) return false;
        if (root.kind === AstKind.Continue) return true;
        if (root instanceof BlockNode) return root.statements.some(hasContinue);
        if (root instanceof IfNode) {
          return hasContinue(root.thenBlock) ||
            !!root.elseBlock && hasContinue(root.elseBlock);
        }
        if (root instanceof SwitchNode) {
          return root.cases.some((c) => hasContinue(c.body));
        }
        return false;
      };
      const needsLabel =
        (n.loopType === LoopType.DoWhile || iteration.length > 0) &&
        hasContinue(n.body);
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
        if (statements.at(-1)?.kind === AstKind.Break) statements.pop();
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

  generateExpression(node: ExprNode): string {
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") return rustStringLiteral(n.value);
        if (n.typeInfo?.name === "bool" && [0, 1].includes(n.value as number)) {
          return String(n.value === 1);
        }
        return String(n.value);
      }
      case AstKind.VarRef:
        return this.symbol((node as VarRefExpr).name);
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        if (n.op === "&&" || n.op === "||") {
          return `(${this.condition(n.left)} ${n.op} ${
            this.condition(n.right)
          })`;
        }
        const left = this.generateExpression(n.left),
          right = this.generateExpression(n.right);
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
          rustSourceType(n.typeInfo?.name)
        }) }`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        const target = n.callee
          ? renderCallCallee(n.callee, (e) => this.generateExpression(e))
          : /^(?:print|println|eprint|eprintln)!$/.test(n.func)
          ? n.func
          : this.symbol(n.func);
        return `${target}(${
          n.args.map((a) => this.generateExpression(a)).join(", ")
        })`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        return `(${this.generateExpression(n.expr)} as ${
          rustSourceType(n.toType.name)
        })`;
      }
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
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        } as usize]`;
      }
      default:
        return `unimplemented!(${rustStringLiteral(AstKind[node.kind])})`;
    }
  }
}
