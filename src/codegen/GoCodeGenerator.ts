import { exactInteger } from "../ir/ConstantFolding.ts";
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
  ReturnNode,
  SwitchNode,
  ThrowNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import {
  goIdentifier,
  goSourceType,
  goStringLiteral,
  goSymbolName,
} from "../semantics/GoTypes.ts";

/** Go syntax over the shared AST. Unresolved runtime/machine effects stay explicit. */
export class GoCodeGenerator implements CodeGenerator {
  private packageName = "";
  private returnType = "int64";
  private types = new Map<string, string>();
  private reserved = new Set<string>();
  constructor(private humanizeSymbols = true) {}
  private symbol(raw: string): string {
    let name = this.humanizeSymbols ? goSymbolName(raw) : raw;
    if (this.packageName && name.startsWith(this.packageName + ".")) {
      name = name.slice(this.packageName.length + 1);
    }
    // Shape instantiations are compiled functions, not recoverable source type parameters.
    if (name.includes("[") || name.includes("(") || name.includes("/")) {
      return goIdentifier(name);
    }
    return name.split(".").map(goIdentifier).join(".");
  }
  generateFunction(fn: FunctionNode): string {
    const name = goSymbolName(fn.name);
    this.packageName = name.split(".")[0];
    this.returnType = goSourceType(fn.signature.returnType.name);
    this.types.clear();
    this.reserved.clear();
    for (const p of fn.signature.parameters) {
      this.types.set(p.name, goSourceType(p.type.name));
    }
    // Go forbids jumping over local declarations. Hoist storage, preserving each initializer's execution point.
    const declarations = new Map<string, VariableDeclNode>();
    walkAst(fn.body, (n) => {
      if (n instanceof VarRefExpr) this.reserved.add(n.name);
      if (n instanceof VariableDeclNode) {
        declarations.set(n.name, n);
        this.types.set(n.name, goSourceType(n.typeDesc?.name));
      }
    });
    const parameters = fn.signature.parameters.map((p) =>
      `${goIdentifier(p.name)} ${goSourceType(p.type.name)}`
    ).join(", ");
    const locals = [...declarations.values()].filter((n) =>
      !fn.signature.parameters.some((p) => p.name === n.name)
    ).map((n) =>
      `\tvar ${goIdentifier(n.name)} ${goSourceType(n.typeDesc?.name)}\n\t_ = ${
        goIdentifier(n.name)
      }\n`
    ).join("");
    return `func ${
      goIdentifier(
        this.packageName && name.startsWith(this.packageName + ".")
          ? name.slice(this.packageName.length + 1)
          : name,
      )
    }(${parameters})${
      this.returnType ? " " + this.returnType : ""
    } {\n${locals}${this.generateBlock(fn.body, 1)}}\n`;
  }
  generateBlock(block: BlockNode, level: number): string {
    return block.statements.map((n) => this.generateStatement(n, level) + "\n")
      .join("");
  }
  private simple(n: AstNode): string {
    return this.generateStatement(n, 0).trim();
  }
  generateStatement(node: AstNode, level: number): string {
    const pad = "\t".repeat(level);
    switch (node.kind) {
      case AstKind.Block:
        return `${pad}{\n${
          this.generateBlock(node as BlockNode, level + 1)
        }${pad}}`;
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        return n.initializer
          ? `${pad}${goIdentifier(n.name)} = ${
            this.coerce(
              n.initializer as ExprNode,
              goSourceType(n.typeDesc?.name),
            )
          }`
          : `${pad}// ${goIdentifier(n.name)}`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        return `${pad}${this.generateExpression(n.target as ExprNode)} = ${
          this.coerce(n.value as ExprNode, this.type(n.target as ExprNode))
        }`;
      }
      case AstKind.ExprStmt: {
        const expr = (node as ExprStmtNode).expr;
        return `${pad}${expr instanceof CallExpr ? "" : "_ = "}${
          this.generateExpression(expr as ExprNode)
        }`;
      }
      case AstKind.Return: {
        const expr = (node as ReturnNode).expr;
        return `${pad}return${
          expr ? " " + this.coerce(expr as ExprNode, this.returnType) : ""
        }`;
      }
      case AstKind.Throw:
        return `${pad}panic(${
          this.generateExpression((node as ThrowNode).expr as ExprNode)
        })`;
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
      case AstKind.Switch: {
        const n = node as SwitchNode;
        let text = `${pad}switch ${
          this.generateExpression(n.expr as ExprNode)
        } {\n`;
        n.cases.forEach((c, i) => {
          text += `${pad}${
            c.label === "default" ? "default" : `case ${c.label}`
          }:\n${this.generateBlock(c.body, level + 1)}`;
          const last = c.body.statements.at(-1);
          if (
            i + 1 < n.cases.length &&
            (!last ||
              ![
                AstKind.Break,
                AstKind.Continue,
                AstKind.Return,
                AstKind.Goto,
                AstKind.Throw,
              ].includes(last.kind))
          ) text += `${pad}\tfallthrough\n`;
        });
        return text + pad + "}";
      }
      case AstKind.Break:
        return pad + "break";
      case AstKind.Continue:
        return pad + "continue";
      case AstKind.Label:
        return `${pad}${goIdentifier((node as LabelNode).name)}: ;`;
      case AstKind.Goto:
        return `${pad}goto ${goIdentifier((node as GotoNode).label)}`;
      default:
        return `${pad}panic(${
          goStringLiteral(`unresolved ${AstKind[node.kind]}`)
        })`;
    }
  }
  private loop(n: LoopNode, level: number): string {
    const pad = "\t".repeat(level);
    let header = "for";
    if (n.loopType === LoopType.ForIn) {
      header += ` _, ${this.generateExpression(n.iterationVariable!)} = range ${
        this.generateExpression(n.iterable!)
      }`;
    } else if (n.loopType === LoopType.DoWhile) {
      let first = "reflowFirst";
      while (this.types.has(first) || this.reserved.has(first)) first += "_";
      this.reserved.add(first);
      header += ` ${first} := true; ${first} || ${
        n.condition ? this.condition(n.condition as ExprNode) : "true"
      }; ${first} = false`;
    } else if (n.loopType === LoopType.For) {
      const post = n.iter instanceof BlockNode
        ? `func() { ${
          n.iter.statements.map((s) => this.simple(s)).join("; ")
        } }()`
        : n.iter
        ? this.simple(n.iter)
        : "";
      header += ` ${n.init ? this.simple(n.init) : ""}; ${
        n.condition ? this.condition(n.condition as ExprNode) : ""
      }; ${post}`;
    } else if (n.condition) {
      header += " " + this.condition(n.condition as ExprNode);
    }
    return `${pad}${header} {\n${this.generateBlock(n.body, level + 1)}${pad}}`;
  }
  private type(n: ExprNode): string | undefined {
    return n instanceof VarRefExpr
      ? this.types.get(n.name) ??
        (n.typeInfo ? goSourceType(n.typeInfo.name) : undefined)
      : n.typeInfo
      ? goSourceType(n.typeInfo.name)
      : undefined;
  }
  private condition(n: ExprNode): string {
    const text = this.generateExpression(n);
    return isBooleanShaped(n) || this.type(n) === "bool"
      ? text
      : `(${text} != ${this.type(n)?.startsWith("*") ? "nil" : "0"})`;
  }
  private coerce(n: ExprNode, expected?: string): string {
    const actual = this.type(n), text = this.generateExpression(n);
    const integer = expected && /^(u?int)(8|16|32|64)$/.exec(expected);
    if (integer && n instanceof ConstExpr && typeof n.value !== "string") {
      const value = exactInteger(n.value);
      if (value !== undefined) {
        return String(
          integer[1] === "uint"
            ? BigInt.asUintN(Number(integer[2]), value)
            : BigInt.asIntN(Number(integer[2]), value),
        );
      }
    }
    if (expected === "bool" && !isBooleanShaped(n) && actual !== "bool") {
      return n instanceof ConstExpr && typeof n.value === "number"
        ? String(n.value !== 0)
        : `(${text} != 0)`;
    }
    if (
      expected && /^(?:u?int(?:8|16|32|64)?|uintptr)$/.test(expected) &&
      (actual === "bool" || isBooleanShaped(n))
    ) {
      return `func() ${expected} { if ${
        this.condition(n)
      } { return 1 }; return 0 }()`;
    }
    if (
      !expected || !actual || actual === expected ||
      n instanceof ConstExpr && typeof n.value !== "string"
    ) return text;
    if (
      /^(?:u?int(?:8|16|32|64)?|uintptr|float(?:32|64))$/.test(expected) &&
      /^(?:u?int(?:8|16|32|64)?|uintptr|float(?:32|64))$/.test(actual)
    ) return `${expected}(${text})`;
    return text;
  }
  generateExpression(node: ExprNode): string {
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        return typeof n.value === "string"
          ? goStringLiteral(n.value)
          : n.typeInfo?.name === "bool"
          ? String(n.value !== 0)
          : String(n.value);
      }
      case AstKind.VarRef:
        return this.types.has((node as VarRefExpr).name)
          ? goIdentifier((node as VarRefExpr).name)
          : this.symbol((node as VarRefExpr).name);
      case AstKind.EnumConst:
        return this.symbol((node as EnumConstExpr).name);
      case AstKind.Binary: {
        const n = node as BinaryExpr;
        if (n.op === "&&" || n.op === "||") {
          return `(${this.condition(n.left)} ${n.op} ${
            this.condition(n.right)
          })`;
        }
        if (["==", "!=", "===", "!=="].includes(n.op)) {
          const pointer = this.type(n.left)?.startsWith("*") &&
              n.right instanceof ConstExpr && n.right.value === 0
            ? n.left
            : this.type(n.right)?.startsWith("*") &&
                n.left instanceof ConstExpr && n.left.value === 0
            ? n.right
            : undefined;
          if (pointer) {
            return `(${this.generateExpression(pointer)} ${
              n.op.includes("!") ? "!=" : "=="
            } nil)`;
          }
        }
        const numeric = [
          this.type(n),
          ...(n.left instanceof ConstExpr ? [] : [this.type(n.left)]),
          ...(n.right instanceof ConstExpr ? [] : [this.type(n.right)]),
        ].filter((t): t is string =>
          !!t && /^(?:u?int(?:8|16|32|64)?|uintptr|float(?:32|64))$/.test(t)
        );
        const bits = (t: string) => Number(t.match(/\d+/)?.[0] ?? 64);
        const common = numeric.reduce<string | undefined>(
          (a, b) => !a || bits(b) > bits(a) ? b : a,
          undefined,
        );
        const left = this.coerce(n.left, common),
          right = this.coerce(n.right, common);
        const width = n.left.typeInfo?.size || n.typeInfo?.size || 64;
        if (n.op === ">>>" || n.op === "asr") {
          return `(${
            n.op === ">>>" ? "uint" : "int"
          }${width}(${left}) >> ${right})`;
        }
        if (n.op === "rol" || n.op === "ror") {
          const shift = `uint(${right}) % ${width}`;
          const value = `uint${width}(${left})`;
          return `(${value} ${
            n.op === "rol" ? "<<" : ">>"
          } (${shift}) | ${value} ${
            n.op === "rol" ? ">>" : "<<"
          } ((${width} - (${shift})) % ${width}))`;
        }
        if (n.op === "signext") {
          return `((int${width}(${left}) << (${width} - ${right})) >> (${width} - ${right}))`;
        }
        const op =
          ({ "===": "==", "!==": "!=", "~/": "/", "~%": "%" } as Record<
            string,
            string
          >)[n.op] ?? n.op;
        return `(${left} ${op} ${right})`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        return n.op === "!"
          ? `(!${this.condition(n.operand)})`
          : `(${String(n.op) === "~" ? "^" : n.op}${
            this.generateExpression(n.operand)
          })`;
      }
      case AstKind.Deref: {
        const n = node as MemExpr;
        const pointer = this.type(n.expr)?.startsWith("*")
          ? this.generateExpression(n.expr)
          : `uintptr(${this.generateExpression(n.expr)})`;
        return `*(*${
          goSourceType(n.typeInfo?.name)
        })(unsafe.Pointer(${pointer}))`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        return `${
          n.callee
            ? renderCallCallee(n.callee, (e) => this.generateExpression(e))
            : this.symbol(n.func)
        }(${
          n.args.map((a, i) =>
            this.coerce(
              a,
              n.parameterTypes?.[i]
                ? goSourceType(n.parameterTypes[i].name)
                : undefined,
            )
          ).join(", ")
        })`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        const type = goSourceType(n.toType.name);
        if (type === "bool") return this.coerce(n.expr, type);
        if (type.startsWith("*")) {
          const value = this.generateExpression(n.expr);
          return `(${type})(unsafe.Pointer(${
            this.type(n.expr)?.startsWith("*") ? value : `uintptr(${value})`
          }))`;
        }
        return this.type(n.expr) === type
          ? this.generateExpression(n.expr)
          : (this.type(n.expr) === "bool" || isBooleanShaped(n.expr))
          ? this.coerce(n.expr, type)
          : `${type}(${this.generateExpression(n.expr)})`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr,
          type = this.type(n) ?? this.type(n.whenTrue) ??
            this.type(n.whenFalse) ?? "int64";
        return `func() ${type} { if ${this.condition(n.condition)} { return ${
          this.coerce(n.whenTrue, type)
        } }; return ${this.coerce(n.whenFalse, type)} }()`;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        return `(${this.generateExpression(n.object)}).${
          goIdentifier(n.member)
        }`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        }]`;
      }
      default:
        return `unresolved_${AstKind[node.kind]}()`;
    }
  }
}
