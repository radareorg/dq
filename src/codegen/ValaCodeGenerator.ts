import {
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
  FunctionNode,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { normalizeRuntimeSymbolName } from "../semantics/RuntimeSymbol.ts";
import {
  type ValaBindings,
  valaCTypeIdentity,
} from "../semantics/ValaBindings.ts";
import { CCodeGenerator } from "./CCodeGenerator.ts";
import { renderCallCallee } from "./codegen.ts";

const TYPES: Record<string, string> = {
  gboolean: "bool",
  _Bool: "bool",
  gchar: "char",
  guchar: "uchar",
  gint: "int",
  guint: "uint",
  gint8: "int8",
  guint8: "uint8",
  gint16: "int16",
  guint16: "uint16",
  gint32: "int32",
  guint32: "uint32",
  gint64: "int64",
  guint64: "uint64",
  glong: "long",
  gulong: "ulong",
  gfloat: "float",
  gdouble: "double",
  gsize: "size_t",
  gssize: "ssize_t",
  int8_t: "int8",
  uint8_t: "uint8",
  int16_t: "int16",
  uint16_t: "uint16",
  int32_t: "int32",
  uint32_t: "uint32",
  int64_t: "int64",
  uint64_t: "uint64",
  "unsigned int": "uint",
  "unsigned long": "ulong",
  "unsigned char": "uchar",
  gpointer: "void*",
  gconstpointer: "void*",
};
const KEYWORDS = new Set(
  "abstract as async base bool break case catch char class const construct continue default delegate delete do double dynamic else ensures enum errordomain extern false finally fixed float for foreach get if in inline int interface internal is lock long namespace new null out override owned params private protected public ref requires return set short signal sizeof size_t ssize_t static string struct switch this throw throws true try typeof uint ulong unichar unowned ushort using value var virtual void volatile weak while yield"
    .split(" "),
);

/** Vala syntax over the shared C-family statement/control-flow renderer. */
export class ValaCodeGenerator extends CCodeGenerator {
  protected override cArrayViews = false;
  private returnType = "void";
  private boolVariables = new Set<string>();
  constructor(private bindings?: ValaBindings, humanizeSymbols = true) {
    super(humanizeSymbols);
  }
  override generatePreamble(): string {
    return "using GLib;";
  }
  sourceType(type: unknown): string {
    const name = String((type as any)?.name ?? type ?? "void").trim();
    const object = this.bindings?.objectTypes.get(valaCTypeIdentity(name));
    if (object) return object + "?";
    if (/^string\??$/.test(name)) return name;
    const clean = name.replace(/\b(?:const|volatile|struct)\b/g, "").replace(
      /\s+/g,
      " ",
    ).trim();
    const pointer = /^(.*?)\s*(\*+)$/.exec(clean.replace(/\s*\*\s*/g, "*"));
    const scalar = (name: string) =>
      typeof TYPES[name] === "string" ? TYPES[name] : name;
    return typeof TYPES[clean] === "string"
      ? TYPES[clean]
      : pointer
      ? scalar(pointer[1]) + pointer[2]
      : clean;
  }
  protected override cIdentifier(name: string): string {
    const normalized = super.cIdentifier(name);
    return KEYWORDS.has(normalized) ? "@" + normalized : normalized;
  }
  override generateFunction(fn: FunctionNode): string {
    this.boolVariables = new Set(
      fn.signature.parameters.filter((p) => this.sourceType(p.type) === "bool")
        .map((p) => p.name),
    );
    this.returnType = this.sourceType(fn.signature.returnType);
    // A native pointer return has no transfer annotation. Keep its raw type
    // until ownership is known instead of introducing an owned Vala result.
    const nativeReturn = String(fn.signature.returnType?.name ?? "void");
    if (this.bindings?.objectTypes.has(valaCTypeIdentity(nativeReturn))) {
      this.returnType = nativeReturn.replace(/\s*\*\s*/g, "*");
    }
    const parameters = fn.signature.parameters.map((parameter) =>
      `${this.sourceType(parameter.type)} ${this.cIdentifier(parameter.name)}`
    ).join(", ");
    return `public static ${this.returnType} ${
      this.cIdentifier(fn.name)
    }(${parameters}) {\n${this.generateBlock(fn.body, 1)}}\n`;
  }
  private boolean(value: ExprNode): ExprNode {
    if (
      isBooleanShaped(value) || this.sourceType(value.typeInfo) === "bool" ||
      value instanceof VarRefExpr && this.boolVariables.has(value.name)
    ) {
      return value;
    }
    if (value instanceof ConditionalExpr) {
      const yes = value.whenTrue, no = value.whenFalse;
      if (yes instanceof ConstExpr && no instanceof ConstExpr) {
        if (yes.value === 1 && no.value === 0) {
          return this.boolean(value.condition);
        }
        if (yes.value === 0 && no.value === 1) {
          return new UnaryExpr(
            value.addrRange,
            UnaryOperator.LogicalNot,
            this.boolean(value.condition),
          );
        }
      }
    }
    if (
      value instanceof ConstExpr && (value.value === 0 || value.value === 1)
    ) {
      return new VarRefExpr(
        value.addrRange,
        value.value === 1 ? "true" : "false",
      );
    }
    return new BinaryExpr(
      value.addrRange,
      BinaryOperator.Ne,
      value,
      new ConstExpr(value.addrRange, 0),
    );
  }
  override generateBlock(block: BlockNode, indent: number): string {
    const previous = new Set(this.boolVariables);
    try {
      return super.generateBlock(block, indent);
    } finally {
      this.boolVariables = previous;
    }
  }
  protected override renderStatement(node: AstNode, indent: number): string {
    const pad = " ".repeat(indent * 4);
    if (node instanceof VariableDeclNode) {
      const type = this.sourceType(node.typeDesc);
      const borrowed = this.bindings?.objectTypes.has(
        valaCTypeIdentity(String(node.typeDesc?.name ?? "")),
      );
      if (type === "bool") this.boolVariables.add(node.name);
      else this.boolVariables.delete(node.name);
      const value = node.initializer
        ? this.generateExpression(
          type === "bool" ? this.boolean(node.initializer) : node.initializer,
          indent,
        )
        : undefined;
      return `${pad}${borrowed ? "unowned " : ""}${type} ${
        this.cIdentifier(node.name)
      }${value === undefined ? "" : ` = ${value}`};`;
    }
    if (
      node instanceof AssignmentNode && node.target instanceof VarRefExpr &&
      this.boolVariables.has(node.target.name)
    ) {
      return `${pad}${this.generateExpression(node.target, indent)} = ${
        this.generateExpression(this.boolean(node.value), indent)
      };`;
    }
    if (node instanceof ReturnNode && node.expr) {
      if (this.returnType === "bool") {
        return `${pad}return ${
          this.generateExpression(this.boolean(node.expr), indent)
        };`;
      }
      if (
        /^int(?:32)?$/.test(this.returnType) && node.expr instanceof CastExpr &&
        /^uint(?:32)?$/.test(this.sourceType(node.expr.toType))
      ) {
        return `${pad}return (${this.returnType}) ${
          this.generateExpression(node.expr, indent)
        };`;
      }
    }
    if (node instanceof IfNode || node instanceof LoopNode) {
      const copy = Object.assign(
        Object.create(Object.getPrototypeOf(node)),
        node,
      );
      if (copy.condition) copy.condition = this.boolean(copy.condition);
      return super.renderStatement(copy, indent);
    }
    return super.renderStatement(node, indent);
  }
  override generateExpression(node: AstNode, indent = 0): string {
    if (
      node instanceof ConstExpr && node.value === 0xffffffff &&
      !node.integerFormat &&
      !/^(?:float|double)$/.test(node.typeInfo?.name ?? "")
    ) return "uint32.MAX";
    if (node instanceof MemberAccessExpr) {
      return `${
        renderCallCallee(node.object, (value) =>
          this.generateExpression(value, indent))
      }${node.arrow ? "->" : "."}${this.cIdentifier(node.member)}`;
    }
    if (node instanceof VarRefExpr) {
      return /^(?:null|NULL)$/.test(node.name)
        ? "null"
        : /^(?:true|false)$/.test(node.name)
        ? node.name
        : this.cIdentifier(node.name);
    }
    if (node instanceof CastExpr) {
      return `((${this.sourceType(node.toType)}) ${
        this.generateExpression(node.expr, indent)
      })`;
    }
    if (
      node instanceof BinaryExpr &&
      [BinaryOperator.Eq, BinaryOperator.Ne].includes(node.op)
    ) {
      const booleanOperand =
        node.right instanceof ConstExpr && node.right.value === 0
          ? node.left
          : node.left instanceof ConstExpr && node.left.value === 0
          ? node.right
          : undefined;
      if (
        booleanOperand &&
        (this.sourceType(booleanOperand.typeInfo) === "bool" ||
          booleanOperand instanceof VarRefExpr &&
            this.boolVariables.has(booleanOperand.name))
      ) {
        const expression = this.generateExpression(booleanOperand, indent);
        return node.op === BinaryOperator.Eq ? `!(${expression})` : expression;
      }
      const nil = (value: ExprNode, other: ExprNode) =>
        value instanceof ConstExpr && value.value === 0 &&
          (this.sourceType(other.typeInfo).endsWith("?") ||
            other.typeInfo?.isPointer)
          ? "null"
          : this.generateExpression(value, indent);
      return `(${nil(node.left, node.right)} ${node.op} ${
        nil(node.right, node.left)
      })`;
    }
    return super.generateExpression(node, indent);
  }
  protected override generateCallExpression(
    call: CallExpr,
    indent: number,
  ): string {
    if (
      !call.callee && !call.receiver &&
      normalizeRuntimeSymbolName(call.func) === "g_strcmp0" &&
      call.args.length === 2
    ) {
      return `GLib.strcmp(${
        call.args.map((arg) =>
          `((string?) ${this.generateExpression(arg, indent)})`
        ).join(", ")
      })`;
    }
    return super.generateCallExpression(call, indent);
  }
}
