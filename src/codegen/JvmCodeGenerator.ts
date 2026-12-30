import { booleanValue } from "../ast/Condition.ts";
import { namedIntegerLimit } from "./IntegerLimits.ts";
import type { TypeInput } from "../types/CTypeParser.ts";
// Shared JVM rendering and register-local bookkeeping for Java and Kotlin.
// Language-specific syntax and idiom recovery stay in the concrete generators.
import { CodeGenerator } from "./codegen.ts";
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
  MemberAccessExpr,
  MemExpr,
  nullishKind,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { astChildren, variableWrite } from "../ast/AstTraversal.ts";
import {
  hasMethodFlag,
  javaIdentifier,
  type JavaMethodDescriptor,
  javaQualifiedName,
  javaSourceType,
  methodOwnerFromFlag,
  parseJavaMethodDescriptor,
} from "../semantics/JavaTypes.ts";
import { isRegisterCallTarget } from "../utils/SymbolName.ts";

export type JvmMethodResolver = (addr: number) => string | undefined;

/** One JVM local: a register together with one family of value types. */
export interface LocalInfo {
  register: string;
  /** Rendered name for this (register, family) pair. */
  name: string;
  /** Statement list the current declaration lives in. */
  declaredIn?: AstNode[];
  /** Source type spelling; undefined lets the initializer decide. */
  type?: string;
  /** Number of writes that belong to this family. */
  writes: number;
  /** Writes located at the top level of the function body. */
  topLevelWrites: number;
  declared: boolean;
  scalar: boolean;
}

export abstract class JvmCodeGenerator implements CodeGenerator {
  protected indentSize = 4;
  protected currentOwner = "";
  protected referencedTypes = new Set<string>();
  protected aliases = new Map<string, string>();
  protected parameterNames = new Set<string>();
  protected families = new Map<string, LocalInfo[]>();
  protected current = new Map<string, LocalInfo>();
  /** Registers read outside every block that writes them need a declaration. */
  protected hoisted = new Set<string>();
  /** Statement list being rendered, for declaration scoping. */
  protected currentList?: AstNode[];
  protected listParents = new Map<AstNode[], AstNode[] | undefined>();
  protected identifier = javaIdentifier;
  protected qualifiedName = javaQualifiedName;
  protected symbolName = javaQualifiedName;
  protected sourceType: (name?: TypeInput, nullable?: boolean) => string =
    javaSourceType;

  constructor(
    protected humanizeSymbols = true,
    protected methodResolver?: JvmMethodResolver,
    readonly recompile = false,
  ) {}

  sourceOwner(fn: FunctionNode) {
    const owner = this.currentOwner || methodOwnerFromFlag(fn.name);
    const parts = javaQualifiedName(owner).split(".");
    const name = this.identifier(parts.pop()!);
    return {
      name,
      packageName: parts.map(this.identifier).join("."),
      types: this.referencedTypes,
      fields: this.instanceFields,
      staticMember: hasMethodFlag(fn.name, "static") || this.classInitializer,
    };
  }

  protected classInitializer = false;
  private instanceFields = new Map<string, string>();
  private receiverRegister?: string;

  protected beginMethod(
    receiver: string | undefined,
    classInitializer: boolean,
  ) {
    this.classInitializer = classInitializer;
    this.receiverRegister = receiver;
    this.instanceFields.clear();
    this.referencedTypes.clear();
  }

  // Only a typed access on the actual dispatch receiver proves this class
  // needs storage. An extension receiver can also render as "this".
  protected recordField(n: MemberAccessExpr) {
    if (
      !this.recompile || !n.javaType || n.staticField || n.propertyAccess ||
      !(n.object instanceof VarRefExpr) ||
      n.object.name !== this.receiverRegister
    ) return;
    this.instanceFields.set(
      this.identifier(n.member),
      this.sourceType(n.javaType),
    );
  }

  protected jvmPreamble(fn: FunctionNode, terminator: string): string {
    return jvmPreamble(
      this.sourceOwner(fn).packageName,
      this.referencedTypes,
      terminator,
    );
  }

  abstract generateFunction(fn: FunctionNode): string;
  abstract generateBlock(block: BlockNode, indentLevel: number): string;
  abstract generateStatement(node: AstNode, indentLevel: number): string;
  protected abstract generateBinary(node: BinaryExpr): string;
  protected abstract generateAllocation(node: CallExpr): string;
  protected abstract generateSpecialCall(node: CallExpr): string | undefined;
  protected abstract generateMethodCall(
    node: CallExpr,
    method: JavaMethodDescriptor,
  ): string;
  protected abstract condition(node: ExprNode): string;

  protected registerLocal(
    register: string,
    name: string,
    type: string,
    version = 0,
  ): LocalInfo {
    const info: LocalInfo = {
      register,
      name,
      type,
      writes: 0,
      topLevelWrites: 0,
      declared: true,
      scalar: this.isScalarType(type.replace(/\?$/, "")),
    };
    const families = this.families.get(register) ?? [];
    families[version] = info;
    this.families.set(register, families);
    this.current.set(register, info);
    return info;
  }

  protected declareVariable(
    rawName: string,
    type: string,
    nextVersion = false,
  ): string {
    const families = this.families.get(rawName) ?? [];
    const version = nextVersion
      ? families.length
      : Math.max(0, families.length - 1);
    const base = this.identifier(rawName);
    const name = version === 0 ? base : `${base}_${version}`;
    this.registerLocal(rawName, name, type, version);
    this.aliases.set(rawName, name);
    return name;
  }

  private scalarTypes?: Set<string>;

  protected isScalarType(type: string): boolean {
    this.scalarTypes ??= new Set(
      ["Z", "B", "C", "S", "I", "J", "F", "D"].map((descriptor) =>
        this.sourceType(descriptor)
      ),
    );
    return this.scalarTypes.has(type);
  }

  protected isPrimitiveType(type: string): boolean {
    return type === this.sourceType("V") || this.isScalarType(type);
  }

  protected resetLocals(
    paramTypes: Map<string, string>,
    body: BlockNode,
  ): void {
    this.families.clear();
    this.current.clear();
    this.listParents.clear();
    this.currentList = undefined;
    for (const [register, type] of paramTypes) {
      this.registerLocal(
        register,
        this.aliases.get(register) ?? register,
        type,
      );
    }
    this.collectLocals(body);
  }

  /**
   * Group every register write by the source type of the value written. A
   * register written with values of one type is one local; writes of other
   * types get their own locals so a recycled register never renders as one
   * untyped variable. Untyped literals (`0`, `1`) join the scalar family.
   */
  protected collectLocals(body: BlockNode): void {
    const byRegister = new Map<
      string,
      { type?: string; constant: boolean; value?: unknown; topLevel: boolean }[]
    >();
    // Statement lists that write / read each register, for hoisting.
    const writeLists = new Map<string, Set<AstNode[]>>();
    const readLists = new Map<string, Set<AstNode[]>>();
    const parentList = new Map<AstNode[], AstNode[] | undefined>();
    const record = (
      map: Map<string, Set<AstNode[]>>,
      register: string,
      list: AstNode[],
    ) => {
      const set = map.get(register) ?? new Set();
      set.add(list);
      map.set(register, set);
    };
    const visit = (
      node: AstNode,
      topLevel: boolean,
      list: AstNode[],
    ): void => {
      if (node instanceof BlockNode) {
        const statements = node.statements;
        if (!parentList.has(statements)) parentList.set(statements, list);
        for (const item of statements) visit(item, topLevel, statements);
        return;
      }
      if (node instanceof VarRefExpr) {
        if (
          this.families.has(node.name) || !this.parameterNames.has(node.name)
        ) record(readLists, node.name, list);
        return;
      }
      const write = variableWrite(node);
      if (write) {
        const { name: register, value } = write;
        if (!value) return;
        const type = this.valueType(value);
        const constant = this.isUntypedConstant(value);
        const param = this.parameterNames.has(register);
        const paramType = param
          ? this.families.get(register)?.[0]?.type
          : undefined;
        // A register recycled for another type needs its own local family.
        if (
          !param ||
          (node instanceof AssignmentNode && paramType !== undefined &&
            type !== undefined &&
            type.replace(/\?$/, "") !== paramType.replace(/\?$/, "") &&
            !constant)
        ) {
          record(writeLists, register, list);
          const writes = byRegister.get(register) ?? [];
          byRegister.set(register, writes);
          writes.push({
            type,
            constant,
            value: value instanceof ConstExpr ? value.value : undefined,
            topLevel,
          });
        }
        visit(value, topLevel, list);
        return;
      }
      const nested = node.kind === AstKind.If || node.kind === AstKind.Loop ||
        node.kind === AstKind.Switch || node.kind === AstKind.Try;
      for (const child of astChildren(node)) {
        visit(child, topLevel && !nested, list);
      }
    };
    parentList.set(body.statements, undefined);
    visit(body, true, body.statements);
    const descends = (
      list: AstNode[] | undefined,
      ancestor: AstNode[],
    ): boolean => {
      for (let current = list; current; current = parentList.get(current)) {
        if (current === ancestor) return true;
      }
      return false;
    };
    this.hoisted.clear();
    for (const [register, reads] of readLists) {
      const writers = writeLists.get(register);
      if (!writers) continue;
      const escapes = [...reads].some((readList) =>
        ![...writers].some((writeList) => descends(readList, writeList))
      );
      if (escapes) this.hoisted.add(register);
    }

    for (const [register, list] of byRegister) {
      if (this.parameterNames.has(register)) {
        // Extra families after the parameter's own.
        const param = this.families.get(register)![0];
        const extra = [...new Set(list.map((w) => w.type!).filter(Boolean))];
        const base = this.identifier(param.name);
        extra.forEach((type, index) => {
          const info: LocalInfo = {
            register,
            name: `${base}_${index + 2}`,
            type,
            writes: list.filter((w) => w.type === type).length,
            topLevelWrites: list.filter((w) =>
              w.type === type && w.topLevel
            ).length,
            declared: false,
            scalar: this.isScalarType(type.replace(/\?$/, "")),
          };
          this.families.get(register)!.push(info);
        });
        continue;
      }
      const typed = [
        ...new Set(
          list.filter((w) => !w.constant && w.type).map((w) => w.type!),
        ),
      ];
      const hasNonZero = list.some((w) => w.constant && w.value !== 0);
      const hasConstants = list.some((w) => w.constant);
      const hasScalar = typed.some((type) =>
        this.isScalarType(type.replace(/\?$/, ""))
      );
      const types = [...typed];
      // Literals need a scalar home: `0` may be null for a lone reference
      // family, any other literal is a number.
      if (hasConstants && !hasScalar && (hasNonZero || types.length !== 1)) {
        types.push(this.sourceType("I"));
      }
      if (types.length === 0) types.push(this.sourceType("I"));
      // Name families in order of first write so the earliest local keeps
      // the bare register name.
      const firstWrite = (type: string): number =>
        list.findIndex((
          w,
        ) => (w.constant ? this.isScalarType(type) : w.type === type));
      types.sort((a, b) => {
        const fa = firstWrite(a);
        const fb = firstWrite(b);
        return (fa < 0 ? list.length : fa) - (fb < 0 ? list.length : fb);
      });
      const base = this.identifier(register);
      const families: LocalInfo[] = types.map((type, index) => ({
        register,
        name: index === 0 ? base : `${base}_${index + 1}`,
        type,
        writes: 0,
        topLevelWrites: 0,
        declared: false,
        scalar: this.isScalarType(type.replace(/\?$/, "")),
      }));
      for (const write of list) {
        const family = this.pickFamily(
          families,
          write.type,
          write.constant,
          families[0],
        );
        family.writes++;
        if (write.topLevel) family.topLevelWrites++;
      }
      this.families.set(register, families);
      this.current.set(register, families[0]);
    }
  }

  protected pickFamily(
    families: LocalInfo[],
    type: string | undefined,
    constant: boolean,
    live: LocalInfo,
  ): LocalInfo {
    if (constant || !type) {
      if (live.scalar || families.length === 1) return live;
      return families.find((family) => family.scalar) ?? live;
    }
    return families.find((family) => family.type === type) ??
      families.find((family) =>
        family.scalar && this.isScalarType(type.replace(/\?$/, ""))
      ) ??
      families[0];
  }

  /** Family that receives a write of `type` to `register`. */
  protected familyFor(
    register: string,
    type: string | undefined,
    constant: boolean,
  ): LocalInfo {
    const families = this.families.get(register);
    if (!families || families.length === 0) {
      const info: LocalInfo = {
        register,
        name: this.identifier(register),
        type,
        writes: 1,
        topLevelWrites: 1,
        declared: false,
        scalar: !!type && this.isScalarType(type.replace(/\?$/, "")),
      };
      this.families.set(register, [info]);
      this.current.set(register, info);
      return info;
    }
    return this.pickFamily(
      families,
      type,
      constant,
      this.current.get(register) ?? families[0],
    );
  }

  protected isUntypedConstant(node: AstNode | undefined): boolean {
    if (node?.kind !== AstKind.Const) return false;
    const constant = node as ConstExpr;
    if (
      typeof constant.value === "string" || constant.literalKind === "class"
    ) return false;
    const annotated = constant.javaType ??
      constant.typeInfo?.name;
    return !annotated || annotated === "int32_t" || annotated === "int" ||
      annotated === "uint32_t";
  }

  /**
   * Families live at a control-flow join: arms that fall through vote, the
   * most common final family wins, and nothing changes for registers the
   * arms left alone.
   */
  protected joinFamilies(
    snapshot: Map<string, LocalInfo>,
    arms: Array<{ finals: Map<string, LocalInfo>; fallsThrough: boolean }>,
  ): Map<string, LocalInfo> {
    const joined = new Map(snapshot);
    const voters = arms.filter((arm) => arm.fallsThrough);
    if (voters.length === 0) return joined;
    const registers = new Set<string>();
    for (const arm of voters) {
      for (const key of arm.finals.keys()) registers.add(key);
    }
    for (const register of registers) {
      const counts = new Map<LocalInfo, number>();
      for (const arm of voters) {
        const info = arm.finals.get(register);
        if (info) counts.set(info, (counts.get(info) ?? 0) + 1);
      }
      let best: LocalInfo | undefined;
      let bestCount = 0;
      for (const [info, count] of counts) {
        if (count > bestCount) {
          best = info;
          bestCount = count;
        }
      }
      if (best) joined.set(register, best);
    }
    return joined;
  }

  /** True when the family's declaration is visible from the current list. */
  protected inScope(info: LocalInfo): boolean {
    if (!info.declaredIn) return true;
    for (let list = this.currentList; list; list = this.listParents.get(list)) {
      if (list === info.declaredIn) return true;
    }
    return false;
  }

  protected varName(node: AstNode | undefined): string | undefined {
    return node?.kind === AstKind.VarRef
      ? (node as VarRefExpr).name
      : undefined;
  }

  public generateExpression(node: ExprNode): string {
    const literal = nullishKind(node);
    if (literal) return literal === "null" ? "null" : "__reflow_undefined";
    switch (node.kind) {
      case AstKind.Const:
        return this.generateConst(node as ConstExpr);
      case AstKind.EnumConst: {
        const n = node as EnumConstExpr;
        return n.enumName
          ? `${this.qualifiedName(n.enumName)}.${this.identifier(n.name)}`
          : this.identifier(n.name);
      }
      case AstKind.VarRef:
        return this.generateVarRef(node as VarRefExpr);
      case AstKind.MemberAccess:
        return this.generateMemberAccess(node as MemberAccessExpr);
      case AstKind.ArrayAccess:
        return this.generateArrayAccess(node as ArrayAccessExpr);
      case AstKind.Unary:
        return this.generateUnary(node as UnaryExpr);
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call:
        return this.generateCall(node as CallExpr);
      case AstKind.Cast:
        return this.generateCast(node as CastExpr);
      case AstKind.Deref:
        return `load(${this.generateExpression((node as MemExpr).expr)})`;
      case AstKind.Conditional:
        return this.generateConditional(node as ConditionalExpr);
      default:
        return "/* unsupported expression */ null";
    }
  }

  protected generateConst(n: ConstExpr): string {
    if (n.literalKind === "class") {
      return this.classLiteral(String(n.value));
    }
    if (typeof n.value === "string") return this.stringLiteral(n.value);
    const type = this.sourceType(
      n.javaType ?? n.typeInfo,
    );
    const bit = type === this.sourceType("Z") ? booleanValue(n) : undefined;
    if (bit !== undefined) return String(bit);
    if (type === this.sourceType("C") && Number.isInteger(n.value)) {
      return this.charLiteral(Number(n.value));
    }
    const limit = namedIntegerLimit(n, type, "jvm");
    if (limit) return limit;
    if (
      type === this.sourceType("J") &&
      (typeof n.value === "bigint" || Number.isInteger(n.value))
    ) {
      return `${n.value}L`;
    }
    if (type === this.sourceType("F") || type === this.sourceType("D")) {
      const literal = this.floatLiteral(
        Number(n.value),
        type === this.sourceType("F"),
      );
      if (literal !== undefined) return literal;
    }
    if (Number.isNaN(n.value)) return "Double.NaN";
    if (n.value === Infinity) return "Double.POSITIVE_INFINITY";
    if (n.value === -Infinity) return "Double.NEGATIVE_INFINITY";
    if (
      Number.isInteger(n.value) &&
      (n.value > 0x7fffffff || n.value < -0x80000000)
    ) return `${n.value}L`;
    return String(n.value);
  }

  protected stringLiteral(value: string): string {
    return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(
      /\u2029/g,
      "\\u2029",
    );
  }

  protected classLiteral(value: string): string {
    return `${this.qualifiedName(value)}.class`;
  }

  protected charLiteral(code: number): string {
    switch (code) {
      case 0x27:
        return "'\\''";
      case 0x5c:
        return "'\\\\'";
      case 0x0a:
        return "'\\n'";
      case 0x0d:
        return "'\\r'";
      case 0x09:
        return "'\\t'";
    }
    if (code >= 0x20 && code < 0x7f) return `'${String.fromCharCode(code)}'`;
    return `'\\u${code.toString(16).padStart(4, "0")}'`;
  }

  protected floatLiteral(value: number, single: boolean): string | undefined {
    if (single && Number.isFinite(value)) {
      return `${Number.isInteger(value) ? `${value}.0` : value}f`;
    }
    return !single && Number.isInteger(value) ? `${value}.0` : undefined;
  }

  protected generateVarRef(n: VarRefExpr): string {
    return this.aliases.get(n.name) ?? this.symbolReference(n.name);
  }

  protected generateMemberAccess(n: MemberAccessExpr): string {
    this.recordField(n);
    return `${this.generateExpression(n.object)}.${this.identifier(n.member)}`;
  }

  protected generateArrayAccess(n: ArrayAccessExpr): string {
    return `${this.generateExpression(n.array)}[${
      this.generateExpression(n.index)
    }]`;
  }

  protected generateUnary(n: UnaryExpr): string {
    const operand = this.generateExpression(n.operand as ExprNode);
    if (String(n.op) === "*") return `load(${operand})`;
    if (String(n.op) === "&") return operand;
    return `(${n.op}${operand})`;
  }

  protected generateCast(n: CastExpr): string {
    return `((${this.sourceType(n.toType)}) ${
      this.generateExpression(n.expr as ExprNode)
    })`;
  }

  protected generateConditional(n: ConditionalExpr): string {
    return `(${this.condition(n.condition)} ? ${
      this.generateExpression(n.whenTrue)
    } : ${this.generateExpression(n.whenFalse)})`;
  }

  protected generateCall(n: CallExpr): string {
    if (n.callee) {
      return this.generateIndirectCall(n);
    }
    if (n.allocationType) return this.generateAllocation(n);
    const special = this.generateSpecialCall(n);
    if (special !== undefined) return special;
    if (isRegisterCallTarget(n.func)) {
      const args = n.args.map((arg) => this.generateExpression(arg)).join(", ");
      return `invoke(${this.symbolReference(n.func)}${
        args ? `, ${args}` : ""
      })`;
    }

    const method = parseJavaMethodDescriptor(n.func);
    if (method) return this.generateMethodCall(n, method);

    const args = n.args.map((arg) => this.generateExpression(arg)).join(", ");
    return `${this.callableName(n.func)}(${args})`;
  }

  protected generateIndirectCall(n: CallExpr): string {
    const args = n.args.map((arg) => this.generateExpression(arg)).join(", ");
    return `invoke(${this.generateExpression(n.callee!)}${
      args ? `, ${args}` : ""
    })`;
  }

  protected valueType(node: AstNode | undefined): string | undefined {
    if (!node) return undefined;
    const javaType = node.javaType;
    if (typeof javaType === "string" && javaType) {
      return this.sourceType(javaType);
    }
    if (node.kind === AstKind.Call && (node as CallExpr).allocationType) {
      return this.sourceType((node as CallExpr).allocationType);
    }
    if (node.kind === AstKind.Cast) {
      return this.sourceType((node as CastExpr).toType);
    }
    if (node.kind === AstKind.Const) {
      return this.constantType(node as ConstExpr);
    }
    return this.inferredType(node);
  }

  protected constantType(constant: ConstExpr): string | undefined {
    if (typeof constant.value === "string") return "String";
    const annotated = constant.typeInfo;
    if (annotated) return this.sourceType(annotated);
    return Number.isInteger(constant.value)
      ? this.sourceType("I")
      : this.sourceType("D");
  }

  protected inferredType(node: AstNode): string | undefined {
    const annotated = node.typeInfo?.name;
    return annotated ? this.annotatedType(annotated) : undefined;
  }

  protected annotatedType(name: string): string | undefined {
    const type = this.sourceType(name);
    return type === "Object" && name !== "Object" ? undefined : type;
  }

  protected descriptorFromCType(name: string | undefined): string {
    for (
      const descriptor of [
        "V",
        "Z",
        "J",
        "D",
        "F",
        "C",
        "B",
        "S",
        "Ljava/lang/String;",
      ]
    ) {
      if (this.sourceType(name) === this.sourceType(descriptor)) {
        return descriptor;
      }
    }
    return "I";
  }

  protected callableName(raw: string): string {
    let name = raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
    if (this.humanizeSymbols) {
      const marker = name.lastIndexOf(".method.");
      if (marker >= 0) name = name.slice(marker + 8);
    }
    return this.symbolName(name);
  }

  protected symbolReference(raw: string): string {
    return this.symbolName(raw.replace(/^(?:sym\.)?(?:imp\.)?/, ""));
  }

  protected singleLineComment(text: string): string {
    return text.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  }

  protected pad(indentLevel: number): string {
    return " ".repeat(indentLevel * this.indentSize);
  }
}

export function jvmPreamble(
  packageName: string,
  types: Set<string>,
  terminator: string,
): string {
  const imports = new Map<string, string>();
  for (const type of types) {
    const qualified = type.replace(/(?:\[\])+$/, "");
    const dot = qualified.lastIndexOf(".");
    if (dot < 1 || /[\r\n]/.test(qualified)) continue;
    const name = qualified.slice(dot + 1);
    // Two different types with the same simple name cannot both be imported.
    if (!imports.has(name)) imports.set(name, qualified);
    else if (imports.get(name) !== qualified) imports.set(name, "");
  }
  const lines: string[] = [];
  for (const qualified of [...imports.values()].sort()) {
    if (!qualified) continue;
    const pkg = qualified.slice(0, qualified.lastIndexOf("."));
    if (pkg === packageName || pkg === "java.lang") continue;
    lines.push(`import ${qualified}${terminator}`);
  }
  return [
    packageName ? `package ${packageName}${terminator}` : "",
    lines.join("\n"),
  ].filter(Boolean).join("\n\n");
}
