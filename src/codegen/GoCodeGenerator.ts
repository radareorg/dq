import { renderBoolean } from "./BooleanLiterals.ts";
import { namedIntegerLimit } from "./IntegerLimits.ts";
import type { TypeInput } from "../types/CTypeParser.ts";
import { convertIntegerLiteral } from "../ast/Integer.ts";
import type { CodeGenerator } from "./codegen.ts";
import { renderCallCallee } from "./codegen.ts";
import {
  AbiProjectionExpr,
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  CompositeExpr,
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
  nullishKind,
  ReturnNode,
  SwitchNode,
  ThrowNode,
  TupleAssignmentNode,
  TupleExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isBooleanShaped, nullLiteral } from "../ast/Condition.ts";
import { localFacts, variableReadNames } from "../ast/AstTraversal.ts";
import {
  goIdentifier,
  goScalarType,
  goSourceType,
  goStringLiteral,
  goSymbolName,
} from "../semantics/GoTypes.ts";

function nilable(type?: string) {
  return !!type &&
    /^(?:\*|\[\]|map\[|(?:<-)?chan(?:<-)? |func\(|(?:error|any|interface\{\})$)/
      .test(type);
}

function goHeader(pkg: string, imports: ReadonlySet<string>) {
  return [
    pkg ? `package ${goIdentifier(pkg)}` : "",
    [...imports].sort().map((path) => `import "${path}"`).join("\n"),
  ].filter(Boolean).join("\n\n");
}

// Go imports belong to the whole file and must precede every declaration.
// Buffer rendered declarations, not the IR and AST of every selected function.
export class GoSourceFile {
  private sections: {
    pkg: string;
    imports: Set<string>;
    functions: string[];
  }[] = [];

  append(generator: GoCodeGenerator, fn: FunctionNode) {
    const pkg = generator.packageFor(fn);
    let section = this.sections.at(-1);
    if (!section || section.pkg !== pkg) {
      section = { pkg, imports: new Set(), functions: [] };
      this.sections.push(section);
    }
    section.functions.push(generator.generateFunction(fn));
    for (const path of generator.imports) section.imports.add(path);
  }

  render() {
    return this.sections.map(({ pkg, imports, functions }) =>
      goHeader(pkg, imports) + "\n\n" + functions.join("\n")
    ).join("\n");
  }
}

/** Go syntax over the shared AST. Unresolved runtime/machine effects stay explicit. */
export class GoCodeGenerator implements CodeGenerator {
  private packageName = "";
  readonly imports = new Set<string>();
  private returnType = "int64";
  private returnTypes: string[] = [];
  private types = new Map<string, string>();
  private reserved = new Set<string>();
  constructor(private humanizeSymbols = true, readonly recompile = false) {}
  packageFor(fn: FunctionNode): string {
    const name = goSymbolName(fn.name).split("/").at(-1)!;
    return name.includes(".")
      ? name.split(".")[0]
      : this.recompile
      ? "main"
      : "";
  }
  generatePreamble(fn: FunctionNode): string {
    return goHeader(this.packageFor(fn), this.imports);
  }
  private sourceType(raw?: TypeInput): string {
    const type = goSourceType(raw);
    const pkg = this.packageName.split("/").at(-1);
    return pkg
      ? type.replace(
        new RegExp(`\\b${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`, "g"),
        "",
      )
      : type;
  }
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
    this.imports.clear();
    const name = goSymbolName(fn.name);
    const dot = name.indexOf(".", name.lastIndexOf("/") + 1);
    this.packageName = dot < 0 ? "" : name.slice(0, dot);
    this.returnType = this.sourceType(fn.signature.returnType);
    this.returnTypes =
      fn.signature.returnTypes?.map((t) => this.sourceType(t)) ??
        (this.returnType ? [this.returnType] : []);
    this.types.clear();
    for (const p of fn.signature.parameters) {
      this.types.set(p.name, this.sourceType(p.type));
    }
    // Go forbids jumping over local declarations. Hoist storage, preserving each initializer's execution point.
    const { declarations, referenced } = localFacts(fn.body);
    this.reserved = referenced;
    for (const n of declarations.values()) {
      this.types.set(n.name, this.sourceType(n.typeInfo));
    }
    const parameters = fn.signature.parameters.map((p) =>
      `${goIdentifier(p.name)} ${this.sourceType(p.type)}`
    ).join(", ");
    const reads = variableReadNames(fn.body);
    const locals = [...declarations.values()].filter((n) =>
      !fn.signature.parameters.some((p) => p.name === n.name) &&
      (this.reserved.has(n.name) || n.initializer)
    ).map((n) =>
      `\tvar ${goIdentifier(n.name)} ${this.sourceType(n.typeInfo)}\n${
        reads.has(n.name) ? "" : `\t_ = ${goIdentifier(n.name)}\n`
      }`
    ).join("");
    return `func ${
      goIdentifier(
        this.packageName && name.startsWith(this.packageName + ".")
          ? name.slice(this.packageName.length + 1)
          : name,
      )
    }(${parameters})${
      this.returnTypes.length > 1
        ? " (" + this.returnTypes.join(", ") + ")"
        : this.returnTypes.length
        ? " " + this.returnTypes[0]
        : ""
    } {\n${locals}${this.generateBlock(fn.body, 1)}}\n`;
  }
  generateBlock(block: BlockNode, level: number): string {
    return block.statements.map((n) => this.generateStatement(n, level))
      .filter((text) => text !== "").map((text) => text + "\n")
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
              this.sourceType(n.typeInfo),
            )
          }`
          : "";
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        if (
          n.target instanceof ArrayAccessExpr &&
          n.target.array instanceof VarRefExpr &&
          n.target.index instanceof VarRefExpr &&
          n.value instanceof BinaryExpr &&
          n.value.left === n.target && n.value.op === "+" &&
          n.value.right instanceof ConstExpr &&
          n.value.right.value === 1
        ) return pad + this.generateExpression(n.target) + "++";
        return `${pad}${this.generateExpression(n.target as ExprNode)} = ${
          this.coerce(n.value as ExprNode, this.type(n.target as ExprNode))
        }`;
      }
      case AstKind.TupleAssignment: {
        const n = node as TupleAssignmentNode;
        return `${pad}${
          n.targets.map((t) => this.generateExpression(t)).join(", ")
        } = ${this.generateExpression(n.value)}`;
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
          expr instanceof TupleExpr
            ? " " + expr.values.map((v, i) =>
              this.coerce(v, this.returnTypes[i])
            ).join(", ")
            : expr
            ? " " + this.coerce(expr as ExprNode, this.returnType)
            : ""
        }`;
      }
      case AstKind.Throw:
        return `${pad}panic(${
          this.generateExpression((node as ThrowNode).expr as ExprNode)
        })`;
      case AstKind.If: {
        const n = node as IfNode;
        const operation = n.condition instanceof TupleAssignmentNode
          ? n.condition.value
          : n.condition;
        if (
          operation instanceof CallExpr && n.elseBlock &&
          (operation.callKind === "go-select-send" ||
            operation.callKind === "go-select-receive")
        ) {
          return `${pad}select {\n${pad}case ${
            n.condition instanceof TupleAssignmentNode
              ? this.simple(n.condition)
              : this.generateExpression(operation)
          }:\n${this.generateBlock(n.thenBlock, level + 1)}${pad}default:\n${
            this.generateBlock(n.elseBlock, level + 1)
          }${pad}}`;
        }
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
        (n.typeInfo ? this.sourceType(n.typeInfo) : undefined)
      : n.typeInfo
      ? this.sourceType(n.typeInfo)
      : undefined;
  }
  private condition(n: ExprNode): string {
    const text = this.generateExpression(n);
    return isBooleanShaped(n) || this.type(n) === "bool"
      ? text
      : `(${text} != ${nilable(this.type(n)) ? "nil" : "0"})`;
  }
  private coerce(n: ExprNode, expected?: string): string {
    if (nilable(expected)) {
      if (
        n instanceof CastExpr && this.sourceType(n.toType) === expected &&
        nullLiteral(n.expr)
      ) return "nil";
      if (n instanceof ConstExpr && nullLiteral(n)) {
        const actual = this.type(n);
        if (!actual || actual === expected || n.literalKind === "null") {
          return "nil";
        }
        if (nilable(actual)) return `(${actual})(nil)`;
        if (expected !== "any" && expected !== "interface{}") return "nil";
      }
    }
    if (expected === "bool") {
      const bit = renderBoolean(n, (v) => this.condition(v));
      if (bit !== undefined) return bit;
    }
    if (
      n instanceof ConstExpr && expected && /^u?int(8|16|32|64)$/.test(expected)
    ) {
      return this.generateExpression(
        convertIntegerLiteral(n, goScalarType(expected)),
      );
    }
    const actual = this.type(n), text = this.generateExpression(n);
    if (expected === "bool" && !isBooleanShaped(n) && actual !== "bool") {
      return n instanceof ConstExpr && typeof n.value === "number"
        ? String(n.value !== 0)
        : `(${text} != 0)`;
    }
    if (
      expected && /^(?:u?int(?:8|16|32|64)?|uintptr)$/.test(expected) &&
      (actual === "bool" || isBooleanShaped(n))
    ) {
      return `func() ${expected} {\n\tif ${
        this.condition(n)
      } {\n\t\treturn 1\n\t}\n\treturn 0\n}()`;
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
  private dataPointer(n: AbiProjectionExpr): string | undefined {
    if (n.word !== 0) return;
    if (n.representation === "slice") {
      return `unsafe.SliceData(${this.generateExpression(n.value)})`;
    }
    if (n.representation === "string") {
      const value = this.generateExpression(n.value);
      const text = n.sourceType === "string" ? value : `string(${value})`;
      return `unsafe.StringData(${text})`;
    }
    if (n.representation === "box") {
      return `&${this.generateExpression(n.value)}`;
    }
  }

  private unsafePointer(expr: ExprNode) {
    this.imports.add("unsafe");
    // A data word used directly as a pointer must stay visible to the GC.
    // Only numeric consumers need the uintptr representation.
    const data = expr instanceof AbiProjectionExpr
      ? this.dataPointer(expr)
      : undefined;
    if (data) return `unsafe.Pointer(${data})`;
    const value = this.generateExpression(expr);
    return `unsafe.Pointer(${
      this.type(expr)?.startsWith("*") ? value : `uintptr(${value})`
    })`;
  }

  generateExpression(node: ExprNode): string {
    const literal = nullishKind(node);
    if (literal) return literal === "null" ? "nil" : "__reflow_undefined";
    switch (node.kind) {
      case AstKind.Const: {
        const n = node as ConstExpr;
        if (nullLiteral(n) && nilable(this.type(n))) return "nil";
        if (
          n.typeInfo && !this.types.has("math") && this.packageName !== "math"
        ) {
          const limit = namedIntegerLimit(n, this.sourceType(n.typeInfo), "go");
          if (limit) {
            this.imports.add("math");
            return limit;
          }
        }
        return typeof n.value === "string"
          ? goStringLiteral(n.value)
          : n.typeInfo?.name === "bool"
          ? String(n.value !== 0 && n.value !== 0n)
          : String(n.value);
      }
      case AstKind.VarRef:
        if ((node as VarRefExpr).name === "_") return "_";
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
          const pointer = nilable(this.type(n.left)) && nullLiteral(n.right)
            ? n.left
            : nilable(this.type(n.right)) && nullLiteral(n.left)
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
        const order = n.integer && ["<", "<=", ">", ">="].includes(n.op) &&
            [8, 16, 32, 64].includes(n.integer.bits)
          ? (n.integer.signed ? "int" : "uint") + n.integer.bits
          : undefined;
        const common = order ?? numeric.reduce<string | undefined>(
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
        return `*(*${this.sourceType(n.typeInfo)})(${
          this.unsafePointer(n.expr)
        })`;
      }
      case AstKind.Call: {
        const n = node as CallExpr;
        if (
          (n.callKind === "go-receive" || n.callKind === "go-select-receive") &&
          n.args.length === 1
        ) {
          return "<-" + this.generateExpression(n.args[0]);
        }
        if (
          (n.callKind === "go-send" || n.callKind === "go-select-send") &&
          n.args.length === 2
        ) {
          return `${this.generateExpression(n.args[0])} <- ${
            this.generateExpression(n.args[1])
          }`;
        }
        if (n.callKind === "go-make") {
          return `make(${this.sourceType(n.typeInfo)}, ${
            n.args.map((a) => this.generateExpression(a)).join(", ")
          })`;
        }
        if (
          n.callKind === "go-reslice" && n.args.length >= 2 &&
          n.args.length <= 4
        ) {
          const [base, ...indices] = n.args.map((arg) =>
            this.generateExpression(arg)
          );
          return `${base}[${indices.length === 1 ? ":" : ""}${
            indices.join(":")
          }]`;
        }
        const callee = n.callee
          ? renderCallCallee(n.callee, (e) => this.generateExpression(e))
          : this.symbol(n.func);
        const standard = !n.callee &&
          /^(bytes|fmt|io|math|os|sort|strconv|strings|time|unsafe)\.[A-Z]/
            .exec(callee);
        if (standard) this.imports.add(standard[1]);
        return `${callee}(${
          n.args.map((a, i) =>
            this.coerce(
              a,
              n.parameterTypes?.[i]
                ? this.sourceType(n.parameterTypes[i])
                : undefined,
            )
          ).join(", ")
        })`;
      }
      case AstKind.Cast: {
        const n = node as CastExpr;
        const type = this.sourceType(n.toType);
        if (type === "bool") return this.coerce(n.expr, type);
        if (type.startsWith("*")) {
          if (nullLiteral(n.expr)) {
            return `(${type})(nil)`;
          }
          return `(${type})(${this.unsafePointer(n.expr)})`;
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
        return `func() ${type} {\n\tif ${
          this.condition(n.condition)
        } {\n\t\treturn ${this.coerce(n.whenTrue, type)}\n\t}\n\treturn ${
          this.coerce(n.whenFalse, type)
        }\n}()`;
      }
      case AstKind.MemberAccess: {
        const n = node as MemberAccessExpr;
        const object = this.generateExpression(n.object);
        return `${
          n.object instanceof VarRefExpr ||
            n.object instanceof MemberAccessExpr ||
            n.object instanceof CallExpr || n.object instanceof ArrayAccessExpr
            ? object
            : `(${object})`
        }.${goIdentifier(n.member)}`;
      }
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.generateExpression(n.array)}[${
          this.generateExpression(n.index)
        }]`;
      }
      case AstKind.Tuple:
        return (node as TupleExpr).values.map((v) => this.generateExpression(v))
          .join(", ");
      case AstKind.Composite: {
        const n = node as CompositeExpr,
          type = this.sourceType(n.typeInfo);
        if (n.rawWords) {
          this.imports.add("unsafe");
          return `*(*${type})(unsafe.Pointer(&[${n.fields.length}]uintptr{${
            n.fields.map((f) => `uintptr(${this.generateExpression(f.value)})`)
              .join(", ")
          }}))`;
        }
        return `${type}{${
          n.fields.map((f) =>
            (f.name ? goIdentifier(f.name) + ": " : "") +
            this.coerce(f.value, this.type(f.value))
          ).join(", ")
        }}`;
      }
      case AstKind.AbiProjection: {
        const n = node as AbiProjectionExpr;
        const data = this.dataPointer(n);
        if (data) {
          this.imports.add("unsafe");
          return `uint64(uintptr(unsafe.Pointer(${data})))`;
        }
        const value = this.generateExpression(n.value);
        if (n.word !== 0 && n.representation === "string") {
          return `uint64(len(${value}))`;
        }
        if (n.word !== 0 && n.representation === "slice") {
          return `uint64(${n.word === 1 ? "len" : "cap"}(${value}))`;
        }
        this.imports.add("unsafe");
        return `uint64((*[2]uintptr)(unsafe.Pointer(&${value}))[${n.word}])`;
      }
      default:
        return `unresolved_${AstKind[node.kind]}()`;
    }
  }
}
