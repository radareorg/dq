// src/codegen/PythonCodeGenerator.ts

import {
  CodeGenerator,
  renderCallCallee,
  withBitwiseHexLiterals,
} from "./codegen.ts";
import { formatHintedInteger } from "../ir/IntegerFormat.ts";
import { someAst, statementTerminates, walkAst } from "../ast/AstTraversal.ts";
import {
  functionAttributeNotes,
  variadicParameterName,
} from "./FunctionAttributes.ts";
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
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  nullishKind,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";

type ControlContext =
  | { kind: "switch"; live: string }
  | { kind: "loop"; node: LoopNode };

export class PythonCodeGenerator implements CodeGenerator {
  private indent = 4;
  private controls: ControlContext[] = [];
  private names = new Set<string>();
  private nextTemp = 0;

  private reserveNames(root: AstNode): void {
    walkAst(root, (node) => {
      if (node instanceof VarRefExpr || node instanceof VariableDeclNode) {
        this.names.add(node.name);
      } else if (node instanceof CallExpr) {
        for (const name of node.func.match(/[A-Za-z_]\w*/g) ?? []) {
          this.names.add(name);
        }
      } else if (node instanceof FunctionNode) {
        this.names.add(node.name);
        for (const parameter of node.signature.parameters) {
          this.names.add(parameter.name);
        }
      }
    });
  }

  private temporary(role: string): string {
    let name: string;
    do name = `__reflow_switch_${this.nextTemp++}_${role}`; while (
      this.names.has(name)
    );
    this.names.add(name);
    return name;
  }

  private inControl(context: ControlContext, render: () => string): string {
    this.controls.push(context);
    try {
      return render();
    } finally {
      this.controls.pop();
    }
  }

  generateFunction(fn: FunctionNode): string {
    this.controls = [];
    this.names.clear();
    this.nextTemp = 0;
    this.reserveNames(fn);
    const params = fn.signature.parameters.map((p) =>
      p.name === "..." ? `*${variadicParameterName(fn)}` : p.name
    ).join(", ");
    const never = fn.attributes.noreturn || fn.summary?.doesNotReturn;
    const notes = functionAttributeNotes(fn, ["noreturn", "variadic"]);
    const usesMath = someAst(
      fn,
      (node) => node instanceof CallExpr && node.callKind === "esil-math",
    );
    let out = (usesMath ? "import math\n" : "") +
      (never ? "from typing import NoReturn\n" : "") +
      (notes ? `# ${notes}\n` : "") +
      `def ${fn.name}(${params})${never ? " -> NoReturn" : ""}:\n`;
    const body = this.generateBlock(fn.body, 1);
    if (body.trim().length === 0) {
      out += `${" ".repeat(this.indent)}pass\n`;
    } else {
      out += body;
    }
    return out;
  }

  public generateBlock(block: BlockNode, indentLevel: number): string {
    this.reserveNames(block);
    let out = "";
    const control = this.controls[this.controls.length - 1];
    for (const stmt of block.statements) {
      // A break can be nested in an if/block. Guard subsequent statements as
      // well as subsequent cases, without introducing a Python loop.
      if (control?.kind === "switch") {
        out += `${" ".repeat(indentLevel * this.indent)}if ${control.live}:\n`;
        out += this.suite(
          this.generateStatement(stmt, indentLevel + 1),
          indentLevel + 1,
        );
      } else {
        out += this.generateStatement(stmt, indentLevel) + "\n";
      }
    }
    return this.suite(out, indentLevel);
  }

  private suite(code: string, indentLevel: number): string {
    if (
      !code.split("\n").some((line) =>
        line.trim() && !line.trim().startsWith("#")
      )
    ) {
      code += `${code && !code.endsWith("\n") ? "\n" : ""}${
        " ".repeat(indentLevel * this.indent)
      }pass\n`;
    }
    return code.endsWith("\n") ? code : code + "\n";
  }

  private generateContinue(indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indent);
    let loop: ControlContext | undefined;
    for (let i = this.controls.length - 1; i >= 0; i--) {
      if (this.controls[i].kind === "loop") {
        loop = this.controls[i];
        break;
      }
    }
    if (loop?.kind === "loop") {
      if (loop.node.loopType === LoopType.For && loop.node.iter) {
        return this.generateStatement(loop.node.iter, indentLevel) +
          `\n${pad}continue`;
      }
      if (loop.node.loopType === LoopType.DoWhile) {
        return `${pad}if not (${
          this.generateExpression(loop.node.condition as ExprNode, indentLevel)
        }):\n${pad}    break\n${pad}continue`;
      }
    }
    return `${pad}continue`;
  }

  private generateSwitch(node: SwitchNode, indentLevel: number): string {
    this.reserveNames(node);
    const simple = this.independentCases(node, indentLevel);
    if (simple !== undefined) return simple;
    const pad = " ".repeat(indentLevel * this.indent);
    const value = this.temporary("value");
    const index = this.temporary("index");
    const live = this.temporary("live");
    let out = `${pad}${value} = ${
      this.generateExpression(node.expr as ExprNode, indentLevel)
    }\n`;
    // Resolve dispatch first, then execute ordered bodies starting at that
    // index. This also handles fallthrough through a default in the middle.
    const defaultIndex = node.cases.findIndex((item) =>
      item.label === "default"
    );
    out += `${pad}${index} = ${defaultIndex}\n`;
    let first = true;
    node.cases.forEach((item, i) => {
      if (item.label === "default") return;
      const label = this.generateExpression(
        new ConstExpr(item.addrRange, item.label),
        indentLevel,
      );
      out += `${pad}${
        first ? "if" : "elif"
      } ${value} == ${label}:\n${pad}    ${index} = ${i}\n`;
      first = false;
    });
    out += `${pad}${live} = True\n`;
    return this.inControl({ kind: "switch", live }, () => {
      node.cases.forEach((item, i) => {
        out += `${pad}if ${live} and 0 <= ${index} <= ${i}:\n`;
        out += this.generateBlock(item.body, indentLevel + 1);
      });
      return out.replace(/\n$/, "");
    });
  }

  // An if/elif chain needs no switch index or break flag when only empty
  // labels fall through. A continue still belongs to the enclosing loop.
  private independentCases(
    node: SwitchNode,
    level: number,
  ): string | undefined {
    const arms: { labels: (string | number)[]; body: BlockNode }[] = [];
    let labels: (string | number)[] = [];
    for (const item of node.cases) {
      labels.push(item.label);
      const body = item.body.statements.slice();
      const tail = body.at(-1);
      if (!tail) continue;
      if (tail.kind === AstKind.Break) body.pop();
      else if (tail.kind !== AstKind.Continue && !statementTerminates(tail)) {
        return;
      }
      if (
        someAst(
          body,
          (n) => n.kind === AstKind.Break || n.kind === AstKind.Goto,
        )
      ) return;
      arms.push({ labels, body: new BlockNode(item.addrRange, body) });
      labels = [];
    }
    if (
      labels.length || !arms.length ||
      arms.some((arm, i) =>
        arm.labels.includes("default") && (i === 0 || i !== arms.length - 1)
      )
    ) return;
    let value = "switch_value";
    while (this.names.has(value)) value = "switch_value_" + this.nextTemp++;
    this.names.add(value);
    const pad = " ".repeat(level * this.indent);
    let out = `${pad}${value} = ${
      this.generateExpression(node.expr as ExprNode, level)
    }\n`;
    for (const [i, arm] of arms.entries()) {
      if (arm.labels.includes("default")) {
        if (!arm.body.statements.length) continue;
        out += pad + "else:\n";
      } else {
        const keys = arm.labels.map((key) =>
          this.generateExpression(new ConstExpr(arm.body.addrRange, key), level)
        );
        const test = keys.length === 1
          ? "== " + keys[0]
          : "in (" + keys.join(", ") + ")";
        out += `${pad}${i ? "elif" : "if"} ${value} ${test}:\n`;
      }
      out += this.generateBlock(arm.body, level + 1);
    }
    return out.trimEnd();
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * this.indent);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const init = n.initializer
          ? this.generateExpression(n.initializer as ExprNode, indentLevel)
          : "None";
        return `${pad}${n.name} = ${init}`;
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        const expr = n.expr
          ? " " + this.generateExpression(n.expr as ExprNode, indentLevel)
          : "";
        return `${pad}return${expr}`;
      }
      case AstKind.Block:
        return this.generateBlock(node as BlockNode, indentLevel).replace(
          /\n$/,
          "",
        );
      case AstKind.Break: {
        const control = this.controls[this.controls.length - 1];
        return control?.kind === "switch"
          ? `${pad}${control.live} = False`
          : `${pad}break`;
      }
      case AstKind.Continue:
        return this.generateContinue(indentLevel);
      case AstKind.Label: {
        const n = node as LabelNode;
        return `${pad}# ${n.name}:`;
      }
      case AstKind.Goto: {
        const n = node as GotoNode;
        return `${pad}# goto ${n.label}`;
      }
      case AstKind.ExprStmt: {
        // ExprStmtNode wraps an expression
        // We can reconstruct by toString, but we want Python syntax
        // So we detect expression kind via (node as any).expr
        const exprNode = (node as any).expr as ExprNode;
        return `${pad}${this.generateExpression(exprNode, indentLevel)}`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        return `${pad}${
          this.generateExpression(n.target as ExprNode, indentLevel)
        } = ${this.generateExpression(n.value as ExprNode, indentLevel)}`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        let str = `${pad}if ${
          this.generateExpression(n.condition as ExprNode, indentLevel)
        }:`;
        str += "\n" + this.generateBlock(n.thenBlock, indentLevel + 1);
        if (n.elseBlock) {
          str += `${pad}else:\n` +
            this.generateBlock(n.elseBlock, indentLevel + 1);
        }
        return str.replace(/\n$/, "");
      }
      case AstKind.Loop: {
        const n = node as LoopNode;
        return this.inControl({ kind: "loop", node: n }, () => {
          switch (n.loopType) {
            case LoopType.While:
              return `${pad}while ${
                this.generateExpression(n.condition as ExprNode, indentLevel)
              }:\n${this.generateBlock(n.body, indentLevel + 1)}`.replace(
                /\n$/,
                "",
              );
            case LoopType.DoWhile:
              // emulate do-while with while True + break
              return `${pad}while True:\n${
                this.generateBlock(n.body, indentLevel + 1)
              }${" ".repeat((indentLevel + 1) * this.indent)}if not (${
                this.generateExpression(n.condition as ExprNode, indentLevel)
              }):\n${" ".repeat((indentLevel + 2) * this.indent)}break`;
            case LoopType.For: {
              // Continue emits the iterator before jumping to this while header.
              const init = n.init
                ? this.generateStatement(n.init as AstNode, indentLevel) + "\n"
                : "";
              const cond = n.condition
                ? this.generateExpression(n.condition as ExprNode, indentLevel)
                : "True";
              const iter = n.iter
                ? this.generateStatement(n.iter as AstNode, indentLevel + 1) +
                  "\n"
                : "";
              const body = this.generateBlock(n.body, indentLevel + 1) + iter;
              return `${init}${pad}while ${cond}:\n${body}`.replace(/\n$/, "");
            }
            case LoopType.ForIn:
              return `${pad}for ${
                this.generateExpression(
                  n.iterationVariable as ExprNode,
                  indentLevel,
                )
              } in ${
                this.generateExpression(n.iterable as ExprNode, indentLevel)
              }:\n${this.generateBlock(n.body, indentLevel + 1)}`.replace(
                /\n$/,
                "",
              );
          }
        });
      }
      case AstKind.Switch:
        return this.generateSwitch(node as SwitchNode, indentLevel);
      case AstKind.SwitchCase:
        return this.generateBlock((node as SwitchCase).body, indentLevel)
          .replace(/\n$/, "");
      default:
        return `${pad}# [unsupported ${AstKind[node.kind]}]`;
    }
  }

  public generateExpression(node: ExprNode, indentLevel: number): string {
    const literal = nullishKind(node);
    if (literal) return literal === "null" ? "None" : "__reflow_undefined";
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (typeof n.value === "string") {
          // Use Python string literal via JSON string for simplicity
          try {
            return JSON.stringify(n.value);
          } catch {
            return `'${String(n.value).replace(/'/g, "\\'")}'`;
          }
        }
        return formatHintedInteger(n.value, n.integerFormat, true) ??
          `${n.value}`;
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
        return `${this.generateExpression(n.object, indentLevel)}.${n.member}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array, indentLevel)}[${
          this.generateExpression(n.index, indentLevel)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        if (n.op === "popcnt") {
          return `(${
            this.generateExpression(n.operand, indentLevel)
          } & 0xffffffffffffffff).bit_count()`;
        }
        return `(${n.op}${
          this.generateExpression(n.operand as ExprNode, indentLevel)
        })`;
      }
      case AstKind.Binary: {
        const n = withBitwiseHexLiterals(node as BinaryExpr);
        if (n.op === "clz") {
          const value = this.generateExpression(n.left, indentLevel);
          const width = this.generateExpression(n.right, indentLevel);
          return `(lambda x, w: w - (x & ((1 << w) - 1)).bit_length())(${value}, min(64, (${width}) & 0xffffffffffffffff))`;
        }
        return `(${
          this.generateExpression(n.left as ExprNode, indentLevel)
        } ${n.op} ${
          this.generateExpression(n.right as ExprNode, indentLevel)
        })`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        if (n.callee) {
          const args = n.args.map((arg) =>
            this.generateExpression(arg, indentLevel)
          ).join(", ");
          return `${
            renderCallCallee(n.callee, (callee) =>
              this.generateExpression(callee, indentLevel))
          }(${args})`;
        }
        if (n.func === "printf") {
          // Map C printf to Python print
          const args = n.args.map((a) =>
            this.generateExpression(a, indentLevel)
          ).join(", ");
          return `print(${args})`;
        }
        const args = n.args.map((a) => this.generateExpression(a, indentLevel))
          .join(", ");
        if (n.callKind === "esil-math") {
          switch (n.func) {
            case "__reflow_esil_log2p1":
              return `(lambda x: math.log1p(x) / math.log(2) if abs(x) < 0.5 else math.log2(1 + x))(${args})`;
            case "__reflow_esil_exp2m1":
              return `(lambda x: math.expm1(x * math.log(2)) if abs(x) < 0.5 else math.exp2(x) - 1)(${args})`;
            case "__reflow_esil_fscale":
              return `(lambda x, s: math.ldexp(x, int(s)) if math.isfinite(s) else x * math.exp2(s))(${args})`;
            default:
              return `math.${n.func}(${args})`;
          }
        }
        return `${n.func}(${args})`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        // ignore casts in Python
        return this.generateExpression(n.expr as ExprNode, indentLevel);
      }
      case AstKind.Deref: {
        const obj = (node as any).expr as ExprNode;
        return `*(${this.generateExpression(obj, indentLevel)})`;
      }
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        const c = this.generateExpression(n.condition, indentLevel);
        const t = this.generateExpression(n.whenTrue, indentLevel);
        const f = this.generateExpression(n.whenFalse, indentLevel);
        return `(${t} if ${c} else ${f})`;
      }
      default:
        return `None`;
    }
  }
}
