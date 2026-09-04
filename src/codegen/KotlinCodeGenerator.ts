// Kotlin backend for Dalvik/DEX decompilation.
//
// Renders the language-neutral AST as Kotlin source. Exact DEX method
// descriptors give the signature; kotlinc's own intrinsics (recovered by
// semantics/Kotlin.ts) give parameter names, extension receivers, string
// templates, property accesses and null idioms. Machine registers become
// `val`/`var` locals typed from the values assigned to them; a register the
// compiler recycled for values of different types becomes several locals.
// The body is rendered twice: the first pass learns which locals are read,
// the second drops pure writes to locals nobody reads.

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
  ThrowNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, FunctionType } from "../ir/IRTypes.ts";
import { cloneAst } from "../ast/HighLevelAST.ts";
import {
  type JavaMethodDescriptor,
  parseJavaMethodDescriptor,
} from "../semantics/JavaTypes.ts";
import {
  isKotlinFacadeClass,
  isKotlinTopLevelFunction,
  isKotlinUpcast,
  isReferenceDescriptor,
  kotlinBoxingCall,
  kotlinCharLiteral,
  kotlinClassName,
  kotlinIdentifier,
  kotlinInfixFunction,
  kotlinScalarType,
  kotlinSimpleName,
  kotlinSourceType,
  kotlinStringLiteral,
} from "../semantics/KotlinTypes.ts";
import {
  isKotlinSyntheticMethod,
  type KotlinFunctionFacts,
  recoverKotlinIdioms,
} from "../semantics/Kotlin.ts";
import { isRegisterCallTarget } from "../utils/SymbolName.ts";

export type KotlinMethodResolver = (addr: number) => string | undefined;

/** One Kotlin local: a register together with one family of value types. */
interface LocalInfo {
  register: string;
  /** Rendered name for this (register, family) pair. */
  name: string;
  /** Statement list the current declaration lives in. */
  declaredIn?: AstNode[];
  /** Kotlin type spelling; undefined lets the initializer decide. */
  type?: string;
  /** Number of writes that belong to this family. */
  writes: number;
  /** Writes located at the top level of the function body. */
  topLevelWrites: number;
  declared: boolean;
  scalar: boolean;
}

const OVERRIDE_NAMES = new Set([
  "toString",
  "equals",
  "hashCode",
  "compareTo",
  "run",
  "call",
  "invoke",
  "iterator",
  "close",
  "get",
  "set",
  "size",
  "apply",
  "accept",
  "handleMessage",
  "describeContents",
  "writeToParcel",
]);

const SCALARS = new Set([
  "Boolean",
  "Byte",
  "Char",
  "Short",
  "Int",
  "Long",
  "Float",
  "Double",
]);

export class KotlinCodeGenerator implements CodeGenerator {
  private indentSize = 4;
  private returnDescriptor = "V";
  private returnsUnit = true;
  private currentOwner = "";
  private currentOwnerDescriptor = "";
  private aliases = new Map<string, string>();
  private parameterNames = new Set<string>();
  private families = new Map<string, LocalInfo[]>();
  private current = new Map<string, LocalInfo>();
  private facts?: KotlinFunctionFacts;
  /** Names read during the first rendering pass. */
  private readNames = new Set<string>();
  private pass: 1 | 2 = 1;
  private loopVariables = new Set<string>();
  /** `n = a.size` locals, so a later `i < n` loop can iterate `a`. */
  private lengthSources = new Map<string, string>();
  /** Registers read outside every block that writes them: need `var x: T`. */
  private hoisted = new Set<string>();

  constructor(
    private humanizeSymbols = true,
    private methodResolver?: KotlinMethodResolver,
  ) {}

  // ---------------------------------------------------------------------------
  //  Functions
  // ---------------------------------------------------------------------------

  generateFunction(fn: FunctionNode): string {
    const sig = fn.signature as FunctionType;
    const rawMethod = this.methodResolver?.(fn.addrRange?.[0]) ?? fn.name;
    const method = parseJavaMethodDescriptor(rawMethod);
    const isStatic = this.hasFlag(fn.name, "static");
    const isClassInit = method?.name === "<clinit>" ||
      /\.method\._clinit_/.test(fn.name);
    const isConstructor = !isClassInit &&
      (method?.name === "<init>" || this.hasFlag(fn.name, "constructor"));
    this.currentOwner = method?.owner || this.ownerFromFlag(fn.name);
    this.currentOwnerDescriptor = `L${this.currentOwner.replace(/\./g, "/")};`;

    this.aliases.clear();
    this.parameterNames.clear();
    this.loopVariables.clear();
    this.readNames.clear();
    this.lengthSources.clear();

    const machineParams = [...(sig.parameters || [])];
    let receiverRegister: string | undefined;
    if (method && !isStatic && !isClassInit && machineParams.length > 0) {
      receiverRegister = machineParams.shift()!.name;
    }
    const parameterRegisters: string[] = [];
    if (method) {
      let slot = 0;
      for (const descriptor of method.parameterDescriptors) {
        parameterRegisters.push(machineParams[slot]?.name ?? `arg${slot}`);
        slot += descriptor === "J" || descriptor === "D" ? 2 : 1;
      }
    } else {
      for (const param of machineParams) parameterRegisters.push(param.name);
    }

    this.facts = recoverKotlinIdioms(
      fn,
      method,
      parameterRegisters,
      receiverRegister,
    );
    this.returnDescriptor = isConstructor || isClassInit
      ? "V"
      : method?.returnDescriptor ??
        this.descriptorFromCType(sig.returnType?.name);
    this.returnsUnit = this.returnDescriptor === "V";

    const paramTypes = new Map<string, string>();
    if (receiverRegister) {
      this.aliases.set(receiverRegister, "this");
      this.parameterNames.add(receiverRegister);
      paramTypes.set(
        receiverRegister,
        kotlinSourceType(this.currentOwnerDescriptor),
      );
    }
    const extension = this.facts.extensionReceiver;
    const params: string[] = [];
    parameterRegisters.forEach((register, index) => {
      const descriptor = method?.parameterDescriptors[index];
      const recovered = this.facts!.parameterNames.get(register);
      const isReceiver = extension === register;
      const name = isReceiver
        ? "this"
        : kotlinIdentifier(recovered ?? register);
      this.aliases.set(register, name);
      this.parameterNames.add(register);
      const nullable = !!descriptor && isReferenceDescriptor(descriptor) &&
        !this.facts!.nonNullParameters.has(register) &&
        !this.hasFlag(fn.name, "private") &&
        !this.hasFlag(fn.name, "synthetic") &&
        method?.name !== "<init>";
      const type = descriptor
        ? this.typeText(descriptor, nullable)
        : this.typeText(machineParams[index]?.type?.name);
      paramTypes.set(register, type);
      if (!isReceiver) {
        const vararg = index === parameterRegisters.length - 1 &&
          this.hasFlag(fn.name, "varargs") && descriptor?.startsWith("[");
        params.push(
          vararg
            ? `vararg ${name}: ${this.typeText(descriptor!.slice(1))}`
            : `${name}: ${type}`,
        );
      }
    });

    let out = "";
    if (fn.annotation) out += `// ${this.singleLineComment(fn.annotation)}\n`;
    if (
      this.hasFlag(fn.name, "synthetic") ||
      isKotlinSyntheticMethod(method?.name || "")
    ) {
      out += "// synthetic (compiler-generated)\n";
    }
    if (this.hasFlag(fn.name, "bridge")) out += "// bridge method\n";
    if (this.hasFlag(fn.name, "synchronized")) out += "@Synchronized\n";
    if (isStatic && !isClassInit && !this.isFileFacade(this.currentOwner)) {
      out += "@JvmStatic\n";
    }
    const modifiers = this.modifiers(fn.name, isStatic, isConstructor, method);

    // Two rendering passes over the same AST: the first collects the names
    // that are read, the second omits pure writes nobody reads.
    let head = "";
    let body = "";
    let expression: string | undefined;
    for (const pass of [1, 2] as const) {
      this.pass = pass;
      this.resetLocals(paramTypes, fn.body);
      const statements = [...fn.body.statements];
      expression = undefined;
      if (isClassInit) {
        head = `${modifiers}init { // static initializer of ${
          kotlinSimpleName(this.currentOwner)
        }`;
        body = this.generateBlock(
          new BlockNode(fn.body.addrRange, statements),
          1,
          { staticInit: true },
        );
        continue;
      }
      if (isConstructor) {
        const delegation = this.constructorDelegation(statements);
        head = `${modifiers}constructor(${params.join(", ")})${delegation}`;
        body = this.hoistedDeclarations(1) +
          this.generateBlock(new BlockNode(fn.body.addrRange, statements), 1);
        continue;
      }
      const receiverType = extension && method
        ? this.typeText(
          method.parameterDescriptors[parameterRegisters.indexOf(extension)],
        )
        : undefined;
      const nameText = kotlinIdentifier(
        method?.name || this.methodFromFlag(fn.name),
      );
      const name = receiverType ? `${receiverType}.${nameText}` : nameText;
      const returnType = this.returnsUnit
        ? ""
        : `: ${this.typeText(this.returnDescriptor, this.facts.returnsNull)}`;
      head = `${modifiers}fun ${name}(${params.join(", ")})${returnType}`;
      expression = this.expressionBody(statements);
      body = expression === undefined
        ? this.hoistedDeclarations(1) +
          this.generateBlock(new BlockNode(fn.body.addrRange, statements), 1)
        : "";
    }
    if (expression !== undefined) return `${out}${head} = ${expression}\n`;
    if (isClassInit) {
      if (body.trim() === "") {
        return `${out}// static initializer of ${
          kotlinSimpleName(this.currentOwner)
        }: compiler-generated only\n`;
      }
      return `${out}${head}\n${body}}\n`;
    }
    if (body.trim() === "") return `${out}${head} {}\n`;
    return `${out}${head} {\n${body}}\n`;
  }

  private resetLocals(paramTypes: Map<string, string>, body: BlockNode): void {
    this.families.clear();
    this.current.clear();
    this.listParents.clear();
    this.currentList = undefined;
    for (const [register, type] of paramTypes) {
      const info: LocalInfo = {
        register,
        name: this.aliases.get(register) ?? register,
        type,
        writes: 0,
        topLevelWrites: 0,
        declared: true,
        scalar: SCALARS.has(type.replace(/\?$/, "")),
      };
      this.families.set(register, [info]);
      this.current.set(register, info);
    }
    this.collectLocals(body);
  }

  /** `fun f() = expr` when the body is exactly one return. */
  private expressionBody(statements: AstNode[]): string | undefined {
    if (this.returnsUnit) return undefined;
    const real = statements.filter((stmt) =>
      stmt.kind !== AstKind.VariableDecl ||
      (stmt as VariableDeclNode).initializer
    );
    if (real.length !== 1 || real[0].kind !== AstKind.Return) return undefined;
    const expr = (real[0] as ReturnNode).expr as ExprNode | undefined;
    if (!expr) return undefined;
    const text = this.generateReturnValue(expr);
    return text.includes("\n") ? undefined : text;
  }

  /** `: super(args)` / `: this(args)` lifted out of a constructor body. */
  private constructorDelegation(statements: AstNode[]): string {
    for (let index = 0; index < statements.length; index++) {
      const stmt = statements[index];
      if (stmt.kind !== AstKind.ExprStmt) continue;
      const call = (stmt as ExprStmtNode).expr;
      const method = parseJavaMethodDescriptor(
        call.kind === AstKind.Call ? (call as CallExpr).func : undefined,
      );
      if (!method || method.name !== "<init>") continue;
      const receiver = (call as CallExpr).args[0];
      if (!receiver || this.generateExpression(receiver) !== "this") continue;
      statements.splice(index, 1);
      const args = this.logicalArgs(call as CallExpr, method).args
        .map((arg, i) =>
          this.generateTyped(
            arg,
            kotlinSourceType(method.parameterDescriptors[i]),
          )
        )
        .join(", ");
      if (method.owner === "java.lang.Object" && !args) return "";
      return method.owner === this.currentOwner
        ? ` : this(${args})`
        : ` : super(${args})`;
    }
    return "";
  }

  // ---------------------------------------------------------------------------
  //  Locals
  // ---------------------------------------------------------------------------

  /**
   * Group every register write by the Kotlin type of the value written. A
   * register written with values of one type is one local; writes of other
   * types get their own locals so a recycled register never renders as one
   * `Any?` variable. Untyped literals (`0`, `1`) join the scalar family.
   */
  private collectLocals(body: BlockNode): void {
    const writes: Array<
      {
        register: string;
        type?: string;
        constant: boolean;
        value?: unknown;
        topLevel: boolean;
      }
    > = [];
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
      node: any,
      topLevel: boolean,
      list: AstNode[],
      isTarget = false,
    ): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, topLevel, list);
        return;
      }
      if (node.kind === AstKind.Block) {
        const statements = (node as BlockNode).statements;
        if (!parentList.has(statements)) parentList.set(statements, list);
        for (const item of statements) visit(item, topLevel, statements);
        return;
      }
      if (node.kind === AstKind.VarRef && !isTarget) {
        const register = (node as VarRefExpr).name;
        if (this.families.has(register) || !this.parameterNames.has(register)) {
          record(readLists, register, list);
        }
      }
      if (
        node.kind === AstKind.Assignment && node.target?.kind === AstKind.VarRef
      ) {
        const register = (node.target as VarRefExpr).name;
        const paramType = this.parameterNames.has(register)
          ? this.families.get(register)?.[0]?.type
          : undefined;
        const written = this.valueType(node.value);
        // A parameter register reused for a value of another type is a new
        // local; same-typed writes are plain reassignments of the parameter.
        const reusesParameter = paramType !== undefined &&
          written !== undefined &&
          written.replace(/\?$/, "") !== paramType.replace(/\?$/, "") &&
          !this.isUntypedConstant(node.value);
        if (!this.parameterNames.has(register) || reusesParameter) {
          record(writeLists, register, list);
          writes.push({
            register,
            type: this.valueType(node.value),
            constant: this.isUntypedConstant(node.value),
            value: node.value?.kind === AstKind.Const
              ? (node.value as ConstExpr).value
              : undefined,
            topLevel,
          });
        }
        visit(node.value, topLevel, list);
        return;
      } else if (node.kind === AstKind.VariableDecl) {
        const declaration = node as VariableDeclNode;
        const init = declaration.initializer as ExprNode | undefined;
        if (!this.parameterNames.has(declaration.name) && init) {
          record(writeLists, declaration.name, list);
          writes.push({
            register: declaration.name,
            type: this.valueType(init),
            constant: this.isUntypedConstant(init),
            value: init.kind === AstKind.Const
              ? (init as ConstExpr).value
              : undefined,
            topLevel,
          });
        }
        visit(init, topLevel, list);
        return;
      }
      const nested = node.kind === AstKind.If || node.kind === AstKind.Loop ||
        node.kind === AstKind.Switch || node.kind === AstKind.Try;
      for (const [key, value] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
          continue;
        }
        if (value && typeof value === "object") {
          visit(value, topLevel && !nested, list);
        }
      }
    };
    parentList.set(body.statements, undefined);
    visit(body.statements, true, body.statements);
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

    const byRegister = new Map<string, Array<typeof writes[number]>>();
    for (const write of writes) {
      const list = byRegister.get(write.register) ?? [];
      list.push(write);
      byRegister.set(write.register, list);
    }
    for (const [register, list] of byRegister) {
      if (this.parameterNames.has(register)) {
        // Extra families after the parameter's own.
        const param = this.families.get(register)![0];
        const extra = [...new Set(list.map((w) => w.type!).filter(Boolean))];
        const base = kotlinIdentifier(param.name);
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
            scalar: SCALARS.has(type.replace(/\?$/, "")),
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
        SCALARS.has(type.replace(/\?$/, ""))
      );
      const types = [...typed];
      // Literals need a scalar home: `0` may be null for a lone reference
      // family, any other literal is a number.
      if (hasConstants && !hasScalar && (hasNonZero || types.length !== 1)) {
        types.push("Int");
      }
      if (types.length === 0) types.push("Int");
      // Name families in order of first write so the earliest local keeps
      // the bare register name.
      const firstWrite = (type: string): number =>
        list.findIndex((
          w,
        ) => (w.constant ? SCALARS.has(type) : w.type === type));
      types.sort((a, b) => {
        const fa = firstWrite(a);
        const fb = firstWrite(b);
        return (fa < 0 ? list.length : fa) - (fb < 0 ? list.length : fb);
      });
      const base = kotlinIdentifier(register);
      const families: LocalInfo[] = types.map((type, index) => ({
        register,
        name: index === 0 ? base : `${base}_${index + 1}`,
        type,
        writes: 0,
        topLevelWrites: 0,
        declared: false,
        scalar: SCALARS.has(type.replace(/\?$/, "")),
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

  private pickFamily(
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
        family.scalar && SCALARS.has(type.replace(/\?$/, ""))
      ) ??
      families[0];
  }

  /** Family that receives a write of `type` to `register`. */
  private familyFor(
    register: string,
    type: string | undefined,
    constant: boolean,
  ): LocalInfo {
    const families = this.families.get(register);
    if (!families || families.length === 0) {
      const info: LocalInfo = {
        register,
        name: kotlinIdentifier(register),
        type,
        writes: 1,
        topLevelWrites: 1,
        declared: false,
        scalar: !!type && SCALARS.has(type.replace(/\?$/, "")),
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

  private isUntypedConstant(node: AstNode | undefined): boolean {
    if (node?.kind !== AstKind.Const) return false;
    const constant = node as ConstExpr;
    if (
      typeof constant.value === "string" || constant.literalKind === "class"
    ) return false;
    const annotated = (constant as any).javaType ??
      (constant.typeInfo as any)?.name;
    return !annotated || annotated === "int32_t" || annotated === "int" ||
      annotated === "uint32_t";
  }

  /** Kotlin type of an expression when the AST records one. */
  private valueType(node: AstNode | undefined): string | undefined {
    if (!node) return undefined;
    const javaType = (node as any).javaType;
    if (
      typeof javaType === "string" && javaType && node.kind !== AstKind.VarRef
    ) {
      return kotlinSourceType(javaType);
    }
    switch (node.kind) {
      case AstKind.Const: {
        const constant = node as ConstExpr;
        if (constant.literalKind === "class") return "Class<*>";
        if (typeof constant.value === "string") return "String";
        const annotated = (constant.typeInfo as any)?.name;
        if (annotated) {
          const scalar = kotlinScalarType(annotated);
          if (scalar) return scalar;
        }
        return Number.isInteger(constant.value) ? undefined : "Double";
      }
      case AstKind.Call: {
        const call = node as CallExpr;
        if (call.allocationType) return kotlinSourceType(call.allocationType);
        if (call.func === "__string_template") return "String";
        if (call.func === "__elvis") {
          return this.valueType(call.args[0]) ?? this.valueType(call.args[1]);
        }
        if (call.func === "__compare") return "Int";
        const method = parseJavaMethodDescriptor(call.func);
        if (method) {
          const boxing = kotlinBoxingCall(method.owner, method.name);
          if (boxing === "box") {
            return kotlinSourceType(method.parameterDescriptors[0]);
          }
          if (boxing === "unbox") {
            return kotlinSourceType(method.returnDescriptor);
          }
          return method.returnDescriptor === "V"
            ? undefined
            : kotlinSourceType(method.returnDescriptor);
        }
        break;
      }
      case AstKind.Cast:
        return kotlinSourceType((node as CastExpr).toType?.name);
      case AstKind.Binary: {
        const binary = node as BinaryExpr;
        if (this.isBooleanOperator(binary.op)) return "Boolean";
        return this.valueType(binary.left) ?? this.valueType(binary.right);
      }
      case AstKind.Unary:
        if (String((node as UnaryExpr).op) === "!") return "Boolean";
        return this.valueType((node as UnaryExpr).operand);
      case AstKind.Conditional: {
        const conditional = node as ConditionalExpr;
        return this.valueType(conditional.whenTrue) ??
          this.valueType(conditional.whenFalse);
      }
      case AstKind.VarRef: {
        const name = (node as VarRefExpr).name;
        const info = this.current.get(name);
        if (info?.type) return info.type;
        if (typeof javaType === "string" && javaType) {
          return kotlinSourceType(javaType);
        }
        break;
      }
      case AstKind.MemberAccess: {
        const access = node as MemberAccessExpr;
        if (access.member === "length" || access.member === "size") {
          return "Int";
        }
        break;
      }
    }
    const annotated = (node.typeInfo as any)?.name;
    if (!annotated) return undefined;
    const spelled = kotlinSourceType(annotated);
    return spelled === "Any" ? undefined : spelled;
  }

  // ---------------------------------------------------------------------------
  //  Blocks and statements
  // ---------------------------------------------------------------------------

  public generateBlock(
    block: BlockNode,
    indentLevel: number,
    options: { staticInit?: boolean } = {},
  ): string {
    const enclosing = this.currentList;
    this.currentList = block.statements;
    if (!this.listParents.has(block.statements)) {
      this.listParents.set(block.statements, enclosing);
    }
    try {
      return this.generateBlockIn(block, indentLevel, options);
    } finally {
      this.currentList = enclosing;
    }
  }

  private generateBlockIn(
    block: BlockNode,
    indentLevel: number,
    options: { staticInit?: boolean } = {},
  ): string {
    let out = "";
    const statements = block.statements;
    const pending = new Map<
      string,
      { statement: AssignmentNode | VariableDeclNode; allocation: CallExpr }
    >();
    const pendingName = (
      entry: { statement: AssignmentNode | VariableDeclNode },
    ): string =>
      entry.statement.kind === AstKind.VariableDecl
        ? (entry.statement as VariableDeclNode).name
        : this.varName((entry.statement as AssignmentNode).target)!;
    const flush = (name?: string) => {
      const entries = name
        ? [pending.get(name)].filter(Boolean)
        : [...pending.values()];
      for (const allocated of entries) {
        const text = this.generateAllocationStatement(
          allocated!.statement,
          allocated!.allocation,
          indentLevel,
        );
        if (text) out += text + "\n";
        pending.delete(pendingName(allocated!));
      }
    };
    for (let index = 0; index < statements.length; index++) {
      const stmt = statements[index];

      const allocation = this.allocationStatement(stmt);
      if (allocation) {
        flush(allocation.name);
        pending.set(allocation.name, allocation);
        continue;
      }
      const constructor = this.constructorStatement(stmt);
      if (constructor) {
        const receiverName = this.varName(constructor.call.args[0]);
        const allocated = receiverName ? pending.get(receiverName) : undefined;
        if (allocated) {
          pending.delete(receiverName!);
          if (
            options.staticInit && /\$Companion$/.test(constructor.method.owner)
          ) continue;
          const descriptors = constructor.method.parameterDescriptors;
          const args = this.logicalArgs(constructor.call, constructor.method)
            .args
            .map((arg, i) =>
              this.generateTyped(arg, kotlinSourceType(descriptors[i]))
            ).join(", ");
          const expression = `${
            this.typeReference(allocated.allocation.allocationType!)
          }(${args})`;
          const text = this.generateAllocationStatement(
            allocated.statement,
            allocated.allocation,
            indentLevel,
            expression,
          );
          if (text) out += text + "\n";
          continue;
        }
      }
      if (options.staticInit && this.isStaticSetup(stmt)) continue;

      // Iterator loops consume the `it = x.iterator()` statement before them.
      const next = statements[index + 1];
      if (
        next?.kind === AstKind.Loop &&
        this.iteratorLoopInfo(next as LoopNode, stmt)
      ) continue;
      this.recordLengthSource(stmt);

      const monitor = this.monitorCall(stmt, "__monitor_enter");
      if (monitor) {
        const rendered = this.generateSynchronized(
          statements,
          index,
          monitor,
          indentLevel,
        );
        if (rendered) {
          out += rendered.text + "\n";
          index = rendered.end;
          continue;
        }
      }

      const guards = this.guardChain(statements, index);
      if (guards) {
        out += this.generateGuardWhen(guards.chain, guards.tail, indentLevel) +
          "\n";
        index = guards.end;
        continue;
      }
      const when = this.whenChain(stmt);
      if (when) {
        out += this.generateWhenChain(when, indentLevel) + "\n";
        continue;
      }
      if (stmt.kind === AstKind.Switch) {
        (this as any).consumedFollower = undefined;
        out += this.generateSwitch(
          stmt as SwitchNode,
          indentLevel,
          statements[index + 1],
        ) + "\n";
        if ((this as any).consumedFollower === statements[index + 1]) index++;
        continue;
      }
      const text = this.renderStatement(
        stmt,
        indentLevel,
        statements[index - 1],
      );
      if (text !== undefined) out += text + "\n";
    }
    flush();
    return out;
  }

  /**
   * Two or more `if (c) { ...; return A }` guards followed by a final
   * return form one `return when { c -> A; ...; else -> Z }`.
   */
  private guardChain(
    statements: AstNode[],
    start: number,
  ): { chain: IfNode[]; tail: AstNode[]; end: number } | undefined {
    const chain: IfNode[] = [];
    let index = start;
    while (index < statements.length) {
      const stmt = statements[index];
      if (stmt.kind !== AstKind.If || (stmt as IfNode).elseBlock) break;
      const last = (stmt as IfNode).thenBlock.statements.slice(-1)[0];
      if (
        !(last?.kind === AstKind.Return && (last as ReturnNode).expr) &&
        last?.kind !== AstKind.Throw
      ) break;
      chain.push(stmt as IfNode);
      index++;
    }
    if (chain.length < 2) return undefined;
    // The tail must end the list with a return.
    const tail = statements.slice(index);
    const tailLast = tail[tail.length - 1];
    if (
      !(tailLast?.kind === AstKind.Return && (tailLast as ReturnNode).expr) &&
      tailLast?.kind !== AstKind.Throw
    ) {
      return undefined;
    }
    if (
      tail.some((stmt) =>
        stmt.kind === AstKind.Label || stmt.kind === AstKind.Goto
      )
    ) return undefined;
    return { chain, tail, end: statements.length - 1 };
  }

  /** Casts made redundant by a smart cast in the current `is` arm. */
  private smartCasts = new Map<string, string>();

  private withSmartCast<T>(condition: ExprNode, render: () => T): T {
    const binary = condition.kind === AstKind.Binary
      ? condition as BinaryExpr
      : undefined;
    const subject = binary?.op === BinaryOperator.InstanceOf
      ? this.varName(binary.left)
      : undefined;
    const type = binary?.op === BinaryOperator.InstanceOf
      ? (binary.right as any).typeName
      : undefined;
    if (!subject || !type) return render();
    const previous = this.smartCasts.get(subject);
    this.smartCasts.set(subject, kotlinSourceType(type));
    try {
      return render();
    } finally {
      if (previous === undefined) this.smartCasts.delete(subject);
      else this.smartCasts.set(subject, previous);
    }
  }

  private generateGuardWhen(
    chainIn: IfNode[],
    tailIn: AstNode[],
    indentLevel: number,
  ): string {
    const pad = this.pad(indentLevel);
    let chain = chainIn;
    let tail = tailIn;
    // `if (!c) { X }; Y` as the final guard reads better as `c -> Y; else -> X`
    // when X is a throw or the tail is a single value.
    const last = chain[chain.length - 1];
    const lastBody = last.thenBlock.statements;
    const positive = this.positiveCondition(last.condition as ExprNode);
    if (
      positive &&
      (lastBody.length === 1 && lastBody[0].kind === AstKind.Throw ||
        tail.length === 1)
    ) {
      const flipped = new IfNode(
        last.addrRange,
        positive,
        new BlockNode(last.addrRange, tail),
      );
      chain = [...chain.slice(0, -1), flipped];
      tail = lastBody;
    }
    // A final `return if (c) A else B` continues the chain as two arms.
    for (let guard = 0; guard < 8; guard++) {
      if (tail.length !== 1 || tail[0].kind !== AstKind.Return) break;
      const value = (tail[0] as ReturnNode).expr;
      if (value?.kind !== AstKind.Conditional) break;
      const conditional = value as ConditionalExpr;
      const arm = new IfNode(
        tail[0].addrRange,
        conditional.condition,
        new BlockNode(tail[0].addrRange, [
          new ReturnNode(tail[0].addrRange, conditional.whenTrue),
        ]),
      );
      chain = [...chain, arm];
      tail = [new ReturnNode(tail[0].addrRange, conditional.whenFalse)];
    }
    const subject = this.whenSubject(chain);
    const snapshot = new Map(this.current);
    let out = subject
      ? `${pad}return when (${subject.text}) {\n`
      : `${pad}return when {\n`;
    for (const node of chain) {
      this.current = new Map(snapshot);
      const label = subject
        ? this.whenLabel(node.condition as ExprNode, subject.name)
        : this.condition(node.condition as ExprNode);
      out += this.withSmartCast(
        node.condition as ExprNode,
        () => this.valueArm(label, node.thenBlock.statements, indentLevel + 1),
      );
    }
    this.current = new Map(snapshot);
    out += this.valueArm("else", tail, indentLevel + 1);
    this.current = snapshot;
    return out + `${pad}}`;
  }

  /** `!(a == b)` / `a != b` as `a == b`, else undefined. */
  private positiveCondition(condition: ExprNode): ExprNode | undefined {
    if (
      condition.kind === AstKind.Unary &&
      String((condition as UnaryExpr).op) === "!"
    ) {
      const inner = (condition as UnaryExpr).operand as ExprNode;
      if (
        inner.kind === AstKind.Binary &&
        (inner as BinaryExpr).op === BinaryOperator.Eq
      ) return inner;
      return undefined;
    }
    if (condition.kind !== AstKind.Binary) return undefined;
    const binary = condition as BinaryExpr;
    if (binary.op === BinaryOperator.Ne) {
      const positive = new BinaryExpr(
        binary.addrRange,
        BinaryOperator.Eq,
        binary.left as ExprNode,
        binary.right as ExprNode,
        binary.typeInfo,
      );
      (positive as any).javaType = (binary as any).javaType;
      return positive;
    }
    if (binary.op === BinaryOperator.LogAnd) {
      // !(a || b) spelled as (!a && !b).
      const left = this.positiveCondition(binary.left as ExprNode);
      const right = this.positiveCondition(binary.right as ExprNode);
      if (left && right) {
        const positive = new BinaryExpr(
          binary.addrRange,
          BinaryOperator.LogOr,
          left,
          right,
          binary.typeInfo,
        );
        (positive as any).javaType = "boolean";
        return positive;
      }
    }
    return undefined;
  }

  /** A when-arm whose last statement's value is the arm's value. */
  private valueArm(
    label: string,
    statements: AstNode[],
    indentLevel: number,
  ): string {
    const pad = this.pad(indentLevel);
    const last = statements[statements.length - 1];
    const body = statements.slice(0, -1);
    const value = last.kind === AstKind.Return
      ? this.generateReturnValue((last as ReturnNode).expr as ExprNode)
      : `throw ${
        this.generateExpression((last as ThrowNode).expr as ExprNode)
      }`;
    if (body.length === 0) return `${pad}${label} -> ${value}\n`;
    const inner = this.generateBlock(
      new BlockNode(last.addrRange, body),
      indentLevel + 1,
    );
    return `${pad}${label} -> {\n${inner}${
      this.pad(indentLevel + 1)
    }${value}\n${pad}}\n`;
  }

  /** Remember `n = a.size` so `for (i in 0 until n)` can iterate `a`. */
  private recordLengthSource(stmt: AstNode): void {
    if (
      stmt.kind !== AstKind.Assignment && stmt.kind !== AstKind.VariableDecl
    ) return;
    const target = stmt.kind === AstKind.Assignment
      ? this.varName((stmt as AssignmentNode).target)
      : (stmt as VariableDeclNode).name;
    const value = stmt.kind === AstKind.Assignment
      ? (stmt as AssignmentNode).value
      : (stmt as VariableDeclNode).initializer;
    if (!target || value?.kind !== AstKind.MemberAccess) return;
    const access = value as MemberAccessExpr;
    const array = this.varName(access.object);
    if (access.member === "length" && array) {
      this.lengthSources.set(target, array);
    }
  }

  /** `Companion = Owner.Companion(null)` and `INSTANCE = Owner()` are implicit. */
  private isStaticSetup(stmt: AstNode): boolean {
    if (stmt.kind === AstKind.Assignment) {
      const target = (stmt as AssignmentNode).target;
      if (target.kind === AstKind.MemberAccess && (target as any).staticField) {
        const member = (target as MemberAccessExpr).member;
        if (["Companion", "INSTANCE", "$ENTRIES", "$VALUES"].includes(member)) {
          return true;
        }
      }
      if (target.kind === AstKind.VarRef && (target as any).singleton) {
        return true;
      }
    }
    if (stmt.kind === AstKind.Return) return !(stmt as ReturnNode).expr;
    return false;
  }

  public generateStatement(node: AstNode, indentLevel: number): string {
    return this.renderStatement(node, indentLevel) ?? "";
  }

  /** A statement, or undefined when the second pass drops it as unread. */
  private renderStatement(
    node: AstNode,
    indentLevel: number,
    previous?: AstNode,
  ): string | undefined {
    const pad = this.pad(indentLevel);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const n = node as VariableDeclNode;
        const initializer = n.initializer as ExprNode | undefined;
        if (!initializer) {
          return this.generateHoistedDeclaration(n, indentLevel);
        }
        return this.generateLocalWrite(n.name, initializer, indentLevel);
      }
      case AstKind.Return: {
        const n = node as ReturnNode;
        if (this.returnsUnit) {
          if (n.expr?.kind === AstKind.Call) {
            return `${pad}${
              this.generateExpression(n.expr as ExprNode)
            }\n${pad}return`;
          }
          return `${pad}return`;
        }
        if (!n.expr) return `${pad}return`;
        return `${pad}return ${this.generateReturnValue(n.expr as ExprNode)}`;
      }
      case AstKind.Break:
        return `${pad}break`;
      case AstKind.Continue:
        return `${pad}continue`;
      case AstKind.Label:
        return `${pad}// ${kotlinIdentifier((node as LabelNode).name)}:`;
      case AstKind.Goto:
        return `${pad}// goto ${kotlinIdentifier((node as GotoNode).label)}`;
      case AstKind.Throw:
        return `${pad}throw ${
          this.generateExpression((node as ThrowNode).expr as ExprNode)
        }`;
      case AstKind.ExprStmt: {
        const expression = (node as ExprStmtNode).expr as ExprNode;
        const text = this.generateExpression(expression);
        if (expression.kind === AstKind.Call) {
          const func = (expression as CallExpr).func;
          if (func === "__monitor_enter" || func === "__monitor_exit") {
            return `${pad}// ${text}`;
          }
          return `${pad}${text}`;
        }
        return `${pad}// ${this.singleLineComment(text)}`;
      }
      case AstKind.Assignment: {
        const n = node as AssignmentNode;
        const value = n.value as ExprNode;
        if (n.target.kind === AstKind.VarRef) {
          return this.generateLocalWrite(
            (n.target as VarRefExpr).name,
            value,
            indentLevel,
          );
        }
        const expected = this.valueType(n.target);
        const valueText = this.generateTyped(value, expected);
        const target = this.generateExpression(n.target as ExprNode);
        const compound = this.compoundAssignment(target, value);
        return `${pad}${compound ?? `${target} = ${valueText}`}`;
      }
      case AstKind.If: {
        const n = node as IfNode;
        const snapshot = new Map(this.current);
        let result = `${pad}if (${
          this.condition(n.condition as ExprNode)
        }) {\n`;
        const arms: Array<
          { finals: Map<string, LocalInfo>; fallsThrough: boolean }
        > = [];
        result += this.withSmartCast(
          n.condition as ExprNode,
          () => this.generateBlock(n.thenBlock, indentLevel + 1),
        );
        arms.push({
          finals: new Map(this.current),
          fallsThrough: this.fallsThrough(n.thenBlock),
        });
        result += `${pad}}`;
        if (n.elseBlock) {
          this.current = new Map(snapshot);
          const only = n.elseBlock.statements.length === 1
            ? n.elseBlock.statements[0]
            : undefined;
          if (only?.kind === AstKind.If) {
            result += ` else ${
              (this.renderStatement(only, indentLevel) ?? "").trimStart()
            }`;
          } else {
            result += ` else {\n${
              this.generateBlock(n.elseBlock, indentLevel + 1)
            }${pad}}`;
          }
          arms.push({
            finals: new Map(this.current),
            fallsThrough: this.fallsThrough(n.elseBlock),
          });
        } else {
          arms.push({ finals: snapshot, fallsThrough: true });
        }
        this.current = this.joinFamilies(snapshot, arms);
        return result;
      }
      case AstKind.Loop: {
        const snapshot = new Map(this.current);
        const text = this.generateLoop(node as LoopNode, indentLevel, previous);
        this.current = this.joinFamilies(snapshot, [
          { finals: new Map(this.current), fallsThrough: true },
          { finals: snapshot, fallsThrough: true },
        ]);
        // Registers the body wrote keep the body's family: the loop is
        // expected to run.
        const bodyFinals = this.lastArmFinals ?? new Map<string, LocalInfo>();
        for (const [register, info] of bodyFinals) {
          this.current.set(register, info);
        }
        return text;
      }
      case AstKind.Switch:
        return this.generateSwitch(node as SwitchNode, indentLevel);
      case AstKind.SwitchCase:
        return this.generateCase(node as SwitchCase, indentLevel);
      case AstKind.Try:
        return this.generateTry(node as TryNode, indentLevel);
      default:
        return `${pad}// Unsupported statement: ${AstKind[node.kind]}`;
    }
  }

  private lastArmFinals?: Map<string, LocalInfo>;

  private fallsThrough(block: BlockNode): boolean {
    const last = block.statements[block.statements.length - 1];
    return !(last?.kind === AstKind.Return || last?.kind === AstKind.Throw ||
      last?.kind === AstKind.Break || last?.kind === AstKind.Continue);
  }

  /**
   * Families live at a control-flow join: arms that fall through vote, the
   * most common final family wins, and nothing changes for registers the
   * arms left alone.
   */
  private joinFamilies(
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

  /**
   * A hoisted `var x: T` is needed only when x is written inside a nested
   * block and read after it; a local written once at the top level, or only
   * used as a loop variable, declares itself at its write.
   */
  private generateHoistedDeclaration(
    _n: VariableDeclNode,
    _indentLevel: number,
  ): string | undefined {
    // Hoisted declarations are emitted at the function start from the
    // scope analysis; the structurer's placeholder carries no extra fact.
    return undefined;
  }

  /** `var x: T` for locals written in a nested block and read outside it. */
  private hoistedDeclarations(indentLevel: number): string {
    const pad = this.pad(indentLevel);
    let out = "";
    for (const register of this.hoisted) {
      if (this.parameterNames.has(register)) continue;
      for (const info of this.families.get(register) ?? []) {
        if (info.declared) continue;
        if (info.writes === info.topLevelWrites) continue;
        if (this.pass === 2 && !this.readNames.has(info.name)) continue;
        if (this.pass === 2 && this.loopVariables.has(info.name)) continue;
        info.declared = true;
        info.declaredIn = undefined;
        out += `${pad}var ${info.name}: ${
          this.nullableIfReference(this.typeText(info.type ?? "Any"))
        }\n`;
      }
    }
    return out;
  }

  /** Declare-on-first-write locals: `val x = ...` then `x = ...`. */
  private generateLocalWrite(
    register: string,
    value: ExprNode,
    indentLevel: number,
  ): string | undefined {
    const pad = this.pad(indentLevel);
    const alias = this.aliases.get(register);
    if (alias === "this") {
      return `${pad}// this = ${this.generateExpression(value)}`;
    }
    const type = this.valueType(value);
    if (this.parameterNames.has(register)) {
      const param = this.families.get(register)![0];
      const other = type &&
          type.replace(/\?$/, "") !== (param.type ?? "").replace(/\?$/, "") &&
          !this.isUntypedConstant(value)
        ? this.families.get(register)!.find((f) =>
          f !== param && f.type === type
        )
        : undefined;
      if (!other) {
        const text = this.generateTyped(value, param.type);
        this.current.set(register, param);
        return `${pad}${alias} = ${text}`;
      }
      const text = this.generateTyped(value, other.type);
      this.current.set(register, other);
      if (other.declared) return `${pad}${other.name} = ${text}`;
      other.declared = true;
      return `${pad}${
        other.writes > 1 ? "var" : "val"
      } ${other.name} = ${text}`;
    }
    const info = this.familyFor(register, type, this.isUntypedConstant(value));
    // Render the value before the write takes effect: `x = x + 1` reads the
    // previous family of x.
    const text = this.generateTyped(value, info.type);
    const previous = this.current.get(register);
    this.current.set(register, info);
    if (
      this.pass === 2 && !this.readNames.has(info.name) && this.isPure(value)
    ) {
      return undefined;
    }
    if (info.declared && this.inScope(info)) {
      const compound = previous === info
        ? this.compoundAssignment(info.name, value)
        : undefined;
      return `${pad}${compound ?? `${info.name} = ${text}`}`;
    }
    info.declared = true;
    info.declaredIn = this.currentList;
    const keyword = info.writes > 1 ? "var" : "val";
    const typeText = this.needsExplicitType(value, info.type) && info.type
      ? `: ${this.nullableIfReference(this.typeText(info.type))}`
      : "";
    return `${pad}${keyword} ${info.name}${typeText} = ${text}`;
  }

  /** `x = x + 1` is `x++`; `x = x op c` is `x op= c`. */
  private compoundAssignment(
    name: string,
    value: ExprNode,
  ): string | undefined {
    if (value.kind !== AstKind.Binary) return undefined;
    const binary = value as BinaryExpr;
    const leftText = this.generateExpression(binary.left as ExprNode);
    if (leftText !== name) return undefined;
    const rightText = this.generateExpression(binary.right as ExprNode);
    const right = binary.right as ExprNode;
    const literal = right.kind === AstKind.Const
      ? (right as ConstExpr).value
      : undefined;
    switch (binary.op) {
      case BinaryOperator.Add:
        if (literal === 1) return `${name}++`;
        if (literal === -1) return `${name}--`;
        return typeof literal === "number" && literal < 0
          ? `${name} -= ${-literal}`
          : `${name} += ${rightText}`;
      case BinaryOperator.Sub:
        if (literal === 1) return `${name}--`;
        return `${name} -= ${rightText}`;
      case BinaryOperator.Mul:
        return `${name} *= ${rightText}`;
      case BinaryOperator.Div:
      case BinaryOperator.SDiv:
        return `${name} /= ${rightText}`;
      case BinaryOperator.Mod:
      case BinaryOperator.SMod:
        return `${name} %= ${rightText}`;
      default:
        return undefined;
    }
  }

  /** Statement list being rendered, for declaration scoping. */
  private currentList?: AstNode[];
  private listParents = new Map<AstNode[], AstNode[] | undefined>();

  /** True when the family's declaration is visible from the current list. */
  private inScope(info: LocalInfo): boolean {
    if (!info.declaredIn) return true;
    for (let list = this.currentList; list; list = this.listParents.get(list)) {
      if (list === info.declaredIn) return true;
    }
    return false;
  }

  private isPure(node: any): boolean {
    if (!node || typeof node !== "object") return true;
    if (Array.isArray(node)) return node.every((item) => this.isPure(item));
    if (node.kind === AstKind.Call) {
      return (node as CallExpr).func === "__new_array" ||
        (node as any).arrayLiteral === true;
    }
    if (node.kind === AstKind.Deref) return false;
    for (const [key, value] of Object.entries(node)) {
      if (key === "addrRange" || key === "typeInfo") continue;
      if (value && typeof value === "object" && !this.isPure(value)) {
        return false;
      }
    }
    return true;
  }

  /** `val x: String? = null` needs the type; `val x = 7` does not. */
  private needsExplicitType(
    value: ExprNode,
    type: string | undefined,
  ): boolean {
    if (!type) return false;
    if (value.kind === AstKind.Const) {
      const constant = value as ConstExpr;
      if (constant.value === 0 && !SCALARS.has(type.replace(/\?$/, ""))) {
        return true;
      }
      const scalar = kotlinScalarType(type);
      return scalar !== undefined &&
        !["Int", "Long", "Double", "Float", "Boolean", "Char"].includes(
          scalar,
        ) &&
        typeof constant.value === "number";
    }
    return false;
  }

  private nullableIfReference(type: string): string {
    if (type.endsWith("?")) return type;
    return SCALARS.has(type) ? type : `${type}?`;
  }

  private generateReturnValue(expr: ExprNode): string {
    const expected = kotlinSourceType(this.returnDescriptor);
    const text = this.generateTyped(expr, expected);
    // A local of a wider type (Any? from `Iterator.next()`) needs the cast
    // the check-cast performed before the return.
    if (
      expr.kind === AstKind.VarRef &&
      isReferenceDescriptor(this.returnDescriptor)
    ) {
      const actual = this.valueType(expr)?.replace(/\?$/, "");
      if (actual && !isKotlinUpcast(expected, actual) && actual === "Any") {
        return `${text} as ${
          this.typeText(this.returnDescriptor, this.facts?.returnsNull)
        }`;
      }
    }
    return text;
  }

  /** Render a value for a slot of known type: 0 -> null/false, ints -> chars. */
  private generateTyped(expr: ExprNode, expected: string | undefined): string {
    if (expr.kind === AstKind.Conditional && expected) {
      const n = expr as ConditionalExpr;
      return `if (${this.condition(n.condition)}) ${
        this.generateTyped(n.whenTrue, expected)
      } else ${this.generateTyped(n.whenFalse, expected)}`;
    }
    if (
      expr.kind === AstKind.Call && (expr as CallExpr).func === "__elvis" &&
      expected
    ) {
      const [value, fallback] = (expr as CallExpr).args;
      return `${this.generateExpression(value)} ?: ${
        this.generateTyped(fallback, expected)
      }`;
    }
    if (expr.kind === AstKind.Const && expected) {
      const constant = expr as ConstExpr;
      const base = expected.replace(/\?$/, "");
      if (typeof constant.value === "number") {
        if (
          constant.value === 0 && !SCALARS.has(base) && base !== "Any" &&
          base !== "Unit"
        ) return "null";
        if (
          base === "Boolean" && (constant.value === 0 || constant.value === 1)
        ) {
          return constant.value === 1 ? "true" : "false";
        }
        if (base === "Char" && Number.isInteger(constant.value)) {
          return kotlinCharLiteral(constant.value);
        }
        if (base === "Long" && Number.isInteger(constant.value)) {
          return `${constant.value}L`;
        }
        if (base === "Float") return this.floatLiteral(constant.value, true);
        if (base === "Double") return this.floatLiteral(constant.value, false);
      }
    }
    return this.generateExpression(expr);
  }

  // ---------------------------------------------------------------------------
  //  Control flow
  // ---------------------------------------------------------------------------

  private generateLoop(
    n: LoopNode,
    indentLevel: number,
    previous?: AstNode,
  ): string {
    const pad = this.pad(indentLevel);
    switch (n.loopType) {
      case LoopType.DoWhile: {
        const body = this.generateBlock(n.body, indentLevel + 1);
        this.lastArmFinals = new Map(this.current);
        return `${pad}do {\n${body}${pad}} while (${
          this.condition(n.condition as ExprNode)
        })`;
      }
      case LoopType.While: {
        const iterator = this.iteratorLoopInfo(n, previous);
        if (iterator) {
          const info = this.familyFor(
            iterator.element,
            iterator.elementType,
            false,
          );
          info.declared = true;
          this.current.set(iterator.element, info);
          this.loopVariables.add(info.name);
          const source = this.generateExpression(iterator.source);
          return `${pad}for (${info.name} in ${source}) {\n${
            this.generateBlock(iterator.body, indentLevel + 1)
          }${pad}}`;
        }
        return `${pad}while (${this.condition(n.condition as ExprNode)}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
      }
      case LoopType.For: {
        const range = this.rangeLoop(n);
        if (range) {
          return `${pad}for (${range.header}) {\n${
            this.generateBlock(range.body, indentLevel + 1)
          }${pad}}`;
        }
        // No C-style for in Kotlin: init before, iteration at the body end.
        let out = "";
        if (n.init) out += this.inlineStatement(n.init, indentLevel);
        out += `${pad}while (${
          n.condition ? this.condition(n.condition as ExprNode) : "true"
        }) {\n`;
        out += this.generateBlock(n.body, indentLevel + 1);
        if (n.iter) out += this.inlineStatement(n.iter, indentLevel + 1);
        out += `${pad}}`;
        return out;
      }
      case LoopType.ForIn:
        return `${pad}for (${
          this.generateExpression(n.iterationVariable as ExprNode)
        } in ${this.generateExpression(n.iterable as ExprNode)}) {\n${
          this.generateBlock(n.body, indentLevel + 1)
        }${pad}}`;
    }
  }

  private inlineStatement(node: AstNode, indentLevel: number): string {
    const statements = node.kind === AstKind.Block
      ? (node as BlockNode).statements
      : [node];
    return statements.map((stmt) => {
      const text = this.renderStatement(stmt, indentLevel);
      return text === undefined ? "" : text + "\n";
    }).join("");
  }

  /**
   * Counted loops: `i = a; i < b; i += 1` is `for (i in a until b)`,
   * `i <= b` is `a..b`, decrements are `downTo`, other strides are `step`.
   * When the body only reads `arr[i]` into one local, iterate the array.
   */
  private rangeLoop(
    n: LoopNode,
  ): { header: string; body: BlockNode } | undefined {
    const init = n.init?.kind === AstKind.Assignment
      ? n.init as AssignmentNode
      : undefined;
    const iter = n.iter?.kind === AstKind.Assignment
      ? n.iter as AssignmentNode
      : undefined;
    const condition = n.condition?.kind === AstKind.Binary
      ? n.condition as BinaryExpr
      : undefined;
    if (!init || !iter || !condition) return undefined;
    const variable = this.varName(init.target);
    if (!variable || this.varName(iter.target) !== variable) return undefined;
    if (this.varName(condition.left) !== variable) return undefined;
    const step = this.strideOf(iter.value as ExprNode, variable);
    if (step === undefined || step === 0) return undefined;
    const start = this.generateExpression(init.value as ExprNode);
    const bound = condition.right as ExprNode;
    const info = this.familyFor(variable, "Int", false);
    info.declared = true;
    this.current.set(variable, info);
    this.loopVariables.add(info.name);
    const name = info.name;
    let header: string | undefined;
    if (step > 0) {
      if (
        condition.op === BinaryOperator.Lt || condition.op === BinaryOperator.Ne
      ) {
        const arrayLoop = step === 1
          ? this.arrayElementLoop(n, variable, bound, init.value as ExprNode)
          : undefined;
        if (arrayLoop) return arrayLoop;
        header = `${name} in ${start} until ${this.generateExpression(bound)}`;
      } else if (condition.op === BinaryOperator.Le) {
        header = `${name} in ${start}..${this.generateExpression(bound)}`;
      }
      if (header && step !== 1) header += ` step ${step}`;
    } else {
      if (condition.op === BinaryOperator.Ge) {
        header = `${name} in ${start} downTo ${this.generateExpression(bound)}`;
      } else if (condition.op === BinaryOperator.Gt) {
        const boundValue = bound.kind === AstKind.Const
          ? (bound as ConstExpr).value
          : undefined;
        const lowered = typeof boundValue === "number"
          ? String(boundValue + 1)
          : `${this.generateExpression(bound)} + 1`;
        header = `${name} in ${start} downTo ${lowered}`;
      }
      if (header && step !== -1) header += ` step ${-step}`;
    }
    if (!header) return undefined;
    return { header, body: n.body };
  }

  /** `for (i in 0 until a.size) { x = a[i]; ... }` is `for (x in a)`. */
  private arrayElementLoop(
    n: LoopNode,
    index: string,
    bound: ExprNode,
    start: ExprNode,
  ): { header: string; body: BlockNode } | undefined {
    if (start.kind !== AstKind.Const || (start as ConstExpr).value !== 0) {
      return undefined;
    }
    let array: string | undefined;
    if (
      bound.kind === AstKind.MemberAccess &&
      (bound as MemberAccessExpr).member === "length"
    ) {
      array = this.varName((bound as MemberAccessExpr).object);
    } else if (bound.kind === AstKind.VarRef) {
      array = this.lengthSources.get((bound as VarRefExpr).name);
    }
    if (!array) return undefined;
    const first = n.body.statements[0];
    if (first?.kind === AstKind.Assignment) {
      const assignment = first as AssignmentNode;
      const element = this.varName(assignment.target);
      if (element && assignment.value.kind === AstKind.ArrayAccess) {
        const access = assignment.value as ArrayAccessExpr;
        if (
          this.varName(access.array) === array &&
          this.varName(access.index) === index
        ) {
          const rest = new BlockNode(
            n.body.addrRange,
            n.body.statements.slice(1),
          );
          if (this.countRefs(rest, index) === 0) {
            const info = this.familyFor(element, this.valueType(access), false);
            info.declared = true;
            this.current.set(element, info);
            this.loopVariables.add(info.name);
            return {
              header: `${info.name} in ${this.localName(array)}`,
              body: rest,
            };
          }
        }
      }
    }
    // Every use of the index is `a[i]`: iterate the elements directly.
    const uses = this.countRefs(n.body, index);
    const elementUses = this.countArrayReads(n.body, array, index);
    if (uses === 0 || uses !== elementUses) return undefined;
    const element = this.freshName("item");
    const body = cloneAst(n.body);
    this.replaceArrayReads(body, array, index, element);
    this.loopVariables.add(element);
    return { header: `${element} in ${this.localName(array)}`, body };
  }

  private countArrayReads(node: any, array: string, index: string): number {
    if (!node || typeof node !== "object") return 0;
    if (Array.isArray(node)) {
      return node.reduce(
        (sum, item) => sum + this.countArrayReads(item, array, index),
        0,
      );
    }
    if (
      node.kind === AstKind.ArrayAccess && this.varName(node.array) === array &&
      this.varName(node.index) === index
    ) {
      return 1;
    }
    let count = 0;
    for (const [key, value] of Object.entries(node)) {
      if (key === "addrRange" || key === "typeInfo") continue;
      if (value && typeof value === "object") {
        count += this.countArrayReads(value, array, index);
      }
    }
    return count;
  }

  private replaceArrayReads(
    node: any,
    array: string,
    index: string,
    element: string,
  ): void {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (
          item?.kind === AstKind.ArrayAccess &&
          this.varName(item.array) === array &&
          this.varName(item.index) === index
        ) {
          node[i] = new VarRefExpr(item.addrRange, element, item.typeInfo);
        } else {
          this.replaceArrayReads(item, array, index, element);
        }
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "addrRange" || key === "typeInfo") continue;
      if (value && typeof value === "object") {
        if (
          (value as any).kind === AstKind.ArrayAccess &&
          this.varName((value as any).array) === array &&
          this.varName((value as any).index) === index
        ) {
          node[key] = new VarRefExpr(
            (value as any).addrRange,
            element,
            (value as any).typeInfo,
          );
        } else {
          this.replaceArrayReads(value, array, index, element);
        }
      }
    }
  }

  private freshName(base: string): string {
    const taken = new Set<string>([...this.aliases.values()]);
    for (const list of this.families.values()) {
      for (const info of list) taken.add(info.name);
    }
    if (!taken.has(base)) return base;
    for (let n = 2;; n++) if (!taken.has(`${base}${n}`)) return `${base}${n}`;
  }

  private strideOf(value: ExprNode, variable: string): number | undefined {
    if (value.kind !== AstKind.Binary) return undefined;
    const binary = value as BinaryExpr;
    if (this.varName(binary.left) !== variable) return undefined;
    if (
      binary.right.kind !== AstKind.Const ||
      typeof (binary.right as ConstExpr).value !== "number"
    ) return undefined;
    const amount = (binary.right as ConstExpr).value as number;
    if (binary.op === BinaryOperator.Add) return amount;
    if (binary.op === BinaryOperator.Sub) return -amount;
    return undefined;
  }

  /**
   * `it = x.iterator(); while (it.hasNext()) { e = it.next(); ... }` is
   * `for (e in x)`. `previous` is the statement before the loop.
   */
  private iteratorLoopInfo(
    n: LoopNode,
    previous: AstNode | undefined,
  ): {
    element: string;
    elementType?: string;
    source: ExprNode;
    body: BlockNode;
  } | undefined {
    if (n.loopType !== LoopType.While || !n.condition) return undefined;
    const call = this.unwrapTruth(n.condition as ExprNode);
    const method = call?.kind === AstKind.Call
      ? parseJavaMethodDescriptor((call as CallExpr).func)
      : undefined;
    if (!method || method.name !== "hasNext") return undefined;
    const iterator = this.varName((call as CallExpr).args[0]);
    const first = n.body.statements[0];
    if (!iterator) return undefined;
    if (first?.kind !== AstKind.Assignment) {
      // `it.next()` folded into its single use: name the element ourselves.
      const nextCalls = this.collectNextCalls(n.body, iterator);
      if (nextCalls.length !== 1 || this.countRefs(n.body, iterator) !== 1) {
        return undefined;
      }
      const source = this.iteratorSourceOf(previous, iterator);
      if (!source) return undefined;
      const element = this.freshName("item");
      const body = cloneAst(n.body);
      const [only] = this.collectNextCalls(body, iterator);
      this.replaceNode(
        body,
        only,
        new VarRefExpr(only.addrRange, element, only.typeInfo),
      );
      return { element, elementType: this.valueType(only), source, body };
    }
    const assignment = first as AssignmentNode;
    const produced = this.stripCasts(assignment.value as ExprNode);
    const next = produced.kind === AstKind.Call
      ? parseJavaMethodDescriptor((produced as CallExpr).func)
      : undefined;
    if (
      !next || next.name !== "next" ||
      this.varName((produced as CallExpr).args[0]) !== iterator
    ) {
      return undefined;
    }
    const element = this.varName(assignment.target);
    if (!element) return undefined;
    const rest = new BlockNode(n.body.addrRange, n.body.statements.slice(1));
    if (this.countRefs(rest, iterator) > 0) return undefined;
    const source = this.iteratorSourceOf(previous, iterator);
    if (!source) return undefined;
    return {
      element,
      elementType: this.valueType(assignment.value),
      source,
      body: rest,
    };
  }

  /** `it = x.iterator()` right before the loop names the iterable. */
  private iteratorSourceOf(
    previous: AstNode | undefined,
    iterator: string,
  ): ExprNode | undefined {
    let source: ExprNode | undefined;
    if (
      previous?.kind === AstKind.Assignment ||
      previous?.kind === AstKind.VariableDecl
    ) {
      const target = previous.kind === AstKind.Assignment
        ? this.varName((previous as AssignmentNode).target)
        : (previous as VariableDeclNode).name;
      const value = previous.kind === AstKind.Assignment
        ? (previous as AssignmentNode).value
        : (previous as VariableDeclNode).initializer;
      const producer = value?.kind === AstKind.Call
        ? parseJavaMethodDescriptor((value as CallExpr).func)
        : undefined;
      if (
        target === iterator && producer?.name === "iterator" &&
        producer.parameterDescriptors.length === 0
      ) {
        source = this.stripCasts((value as CallExpr).args[0]);
      }
    }
    return source;
  }

  private collectNextCalls(node: any, iterator: string): CallExpr[] {
    const out: CallExpr[] = [];
    const visit = (n: any): void => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const item of n) visit(item);
        return;
      }
      if (n.kind === AstKind.Call) {
        const method = parseJavaMethodDescriptor((n as CallExpr).func);
        if (
          method?.name === "next" &&
          this.varName((n as CallExpr).args[0]) === iterator
        ) out.push(n);
      }
      for (const [key, value] of Object.entries(n)) {
        if (key === "addrRange" || key === "typeInfo") continue;
        if (value && typeof value === "object") visit(value);
      }
    };
    visit(node);
    return out;
  }

  private replaceNode(root: any, target: any, replacement: any): void {
    if (!root || typeof root !== "object") return;
    if (Array.isArray(root)) {
      for (let i = 0; i < root.length; i++) {
        if (root[i] === target) root[i] = replacement;
        else this.replaceNode(root[i], target, replacement);
      }
      return;
    }
    for (const [key, value] of Object.entries(root)) {
      if (key === "addrRange" || key === "typeInfo") continue;
      if (value === target) root[key] = replacement;
      else if (value && typeof value === "object") {
        this.replaceNode(value, target, replacement);
      }
    }
  }

  private stripCasts(node: ExprNode): ExprNode {
    let current = node;
    while (current.kind === AstKind.Cast) {
      current = (current as CastExpr).expr as ExprNode;
    }
    return current;
  }

  private unwrapTruth(expr: ExprNode): ExprNode {
    if (expr.kind === AstKind.Binary) {
      const binary = expr as BinaryExpr;
      if (
        binary.op === BinaryOperator.Ne &&
        binary.right.kind === AstKind.Const &&
        (binary.right as ConstExpr).value === 0
      ) {
        return binary.left as ExprNode;
      }
    }
    return expr;
  }

  private generateSwitch(
    n: SwitchNode,
    indentLevel: number,
    follower?: AstNode,
  ): string {
    const pad = this.pad(indentLevel);
    const subject = this.generateExpression(n.expr as ExprNode);
    const snapshot = new Map(this.current);
    const arms: Array<
      { finals: Map<string, LocalInfo>; fallsThrough: boolean }
    > = [];
    // `x = E` in every arm followed by `return x` is a when-expression.
    const assigned = this.switchAssignsOne(n);
    let result = "";
    if (
      assigned && follower?.kind === AstKind.Return &&
      this.varName((follower as ReturnNode).expr) === assigned
    ) {
      result = `${pad}return when (${subject}) {\n`;
    } else if (assigned) {
      const info = this.familyFor(
        assigned,
        this.valueType(this.switchArmValue(n.cases[0])),
        false,
      );
      const keyword = info.declared ? "" : info.writes > 1 ? "var " : "val ";
      info.declared = true;
      this.current.set(assigned, info);
      result = `${pad}${keyword}${info.name} = when (${subject}) {\n`;
    } else {
      result = `${pad}when (${subject}) {\n`;
    }
    let labels: string[] = [];
    for (const branch of n.cases) {
      const label = branch.label === "default" ? "else" : String(branch.label);
      labels.push(label);
      if (branch.body.statements.length === 0) continue;
      const head = labels.includes("else") ? "else" : labels.join(", ");
      labels = [];
      this.current = new Map(snapshot);
      const body = branch.body.statements.filter((stmt) =>
        stmt.kind !== AstKind.Break
      );
      if (assigned) {
        const value = this.switchArmValue(branch);
        if (value) {
          const info = this.familyFor(assigned, this.valueType(value), false);
          result += `${this.pad(indentLevel + 1)}${head} -> ${
            this.generateTyped(value, info.type)
          }\n`;
        } else {
          result += this.whenArm(
            head,
            new BlockNode(branch.body.addrRange, body),
            indentLevel + 1,
          );
        }
      } else {
        result += this.whenArm(
          head,
          new BlockNode(branch.body.addrRange, body),
          indentLevel + 1,
        );
      }
      const last = body[body.length - 1];
      arms.push({
        finals: new Map(this.current),
        fallsThrough:
          !(last?.kind === AstKind.Return || last?.kind === AstKind.Throw),
      });
    }
    this.current = this.joinFamilies(snapshot, arms);
    if (assigned) {
      const info = this.familyFor(
        assigned,
        this.valueType(this.switchArmValue(n.cases[0])),
        false,
      );
      this.current.set(assigned, info);
      (this as any).consumedFollower = result.startsWith(`${pad}return`)
        ? follower
        : undefined;
    }
    return result + `${pad}}`;
  }

  /** Register every non-throwing arm assigns exactly once (then breaks). */
  private switchAssignsOne(n: SwitchNode): string | undefined {
    let name: string | undefined;
    for (const branch of n.cases) {
      const body = branch.body.statements.filter((stmt) =>
        stmt.kind !== AstKind.Break
      );
      if (body.length === 0) continue;
      if (body.length === 1 && body[0].kind === AstKind.Throw) continue;
      if (body.length === 1 && body[0].kind === AstKind.Assignment) {
        const target = this.varName((body[0] as AssignmentNode).target);
        if (!target) return undefined;
        if (name && name !== target) return undefined;
        name = target;
        continue;
      }
      return undefined;
    }
    return name;
  }

  private switchArmValue(branch: SwitchCase): ExprNode | undefined {
    const body = branch.body.statements.filter((stmt) =>
      stmt.kind !== AstKind.Break
    );
    if (body.length === 1 && body[0].kind === AstKind.Assignment) {
      return (body[0] as AssignmentNode).value as ExprNode;
    }
    if (body.length === 1 && body[0].kind === AstKind.Throw) {
      return undefined;
    }
    return undefined;
  }

  private generateCase(branch: SwitchCase, indentLevel: number): string {
    const label = branch.label === "default" ? "else" : String(branch.label);
    return this.whenArm(label, branch.body, indentLevel).replace(/\n$/, "");
  }

  /** An if/else-if chain with at least two tests reads as `when`. */
  private whenChain(stmt: AstNode): IfNode[] | undefined {
    if (stmt.kind !== AstKind.If) return undefined;
    const chain: IfNode[] = [];
    let node: IfNode | undefined = stmt as IfNode;
    while (node) {
      chain.push(node);
      const only: AstNode | undefined = node.elseBlock?.statements.length === 1
        ? node.elseBlock.statements[0]
        : undefined;
      node = only?.kind === AstKind.If ? only as IfNode : undefined;
    }
    return chain.length >= 2 ? chain : undefined;
  }

  private generateWhenChain(chain: IfNode[], indentLevel: number): string {
    const pad = this.pad(indentLevel);
    const subject = this.whenSubject(chain);
    let out = subject ? `${pad}when (${subject.text}) {\n` : `${pad}when {\n`;
    for (const node of chain) {
      const label = subject
        ? this.whenLabel(node.condition as ExprNode, subject.name)
        : this.condition(node.condition as ExprNode);
      out += this.withSmartCast(
        node.condition as ExprNode,
        () => this.whenArm(label, node.thenBlock, indentLevel + 1),
      );
    }
    const last = chain[chain.length - 1];
    if (last.elseBlock) {
      out += this.whenArm("else", last.elseBlock, indentLevel + 1);
    }
    return out + `${pad}}`;
  }

  private whenArm(
    label: string,
    block: BlockNode,
    indentLevel: number,
  ): string {
    const pad = this.pad(indentLevel);
    if (block.statements.length === 1) {
      const only = this.renderStatement(block.statements[0], 0);
      if (only !== undefined && !only.includes("\n")) {
        return `${pad}${label} -> ${only}\n`;
      }
    }
    return `${pad}${label} -> {\n${
      this.generateBlock(block, indentLevel + 1)
    }${pad}}\n`;
  }

  /** Every arm compares the same variable with a constant: `when (x)`. */
  private whenSubject(
    chain: IfNode[],
  ): { name: string; text: string } | undefined {
    if (chain.length < 2) return undefined;
    let subject: string | undefined;
    for (const node of chain) {
      const candidate = this.whenArmSubject(node.condition as ExprNode);
      if (!candidate) return undefined;
      if (subject && subject !== candidate) return undefined;
      subject = candidate;
    }
    if (!subject) return undefined;
    return { name: subject, text: this.localName(subject) };
  }

  /** Variable an arm condition tests, when it fits a `when (x)` label. */
  private whenArmSubject(condition: ExprNode): string | undefined {
    if (condition.kind !== AstKind.Binary) return undefined;
    const binary = condition as BinaryExpr;
    if (binary.op === BinaryOperator.LogOr) {
      const left = this.whenArmSubject(binary.left as ExprNode);
      const right = this.whenArmSubject(binary.right as ExprNode);
      return left && left === right ? left : undefined;
    }
    if (binary.op === BinaryOperator.LogAnd) {
      const range = this.rangeCheck(
        binary.left as ExprNode,
        binary.right as ExprNode,
      );
      return range
        ? range.split(" ")[0] && this.rangeSubject(binary)
        : undefined;
    }
    const left = this.varName(binary.left);
    if (!left) return undefined;
    if (binary.op === BinaryOperator.Eq) {
      const right = binary.right as ExprNode;
      return right.kind === AstKind.Const ||
          right.kind === AstKind.MemberAccess || right.kind === AstKind.VarRef
        ? left
        : undefined;
    }
    return binary.op === BinaryOperator.InstanceOf ? left : undefined;
  }

  /** Register tested by a range check `a <= x && x < b`. */
  private rangeSubject(binary: BinaryExpr): string | undefined {
    const lower = binary.left as ExprNode;
    if (lower.kind !== AstKind.Binary) return undefined;
    const sides = [(lower as BinaryExpr).left, (lower as BinaryExpr).right];
    const upper = binary.right as ExprNode;
    if (upper.kind !== AstKind.Binary) return undefined;
    const upperSides = [(upper as BinaryExpr).left, (upper as BinaryExpr).right]
      .map((s) => this.varName(s));
    for (const side of sides) {
      const name = this.varName(side);
      if (name && upperSides.includes(name)) return name;
    }
    return undefined;
  }

  private whenLabel(condition: ExprNode, subject: string): string {
    const binary = condition as BinaryExpr;
    if (binary.op === BinaryOperator.InstanceOf) {
      return `is ${this.generateExpression(binary.right as ExprNode)}`;
    }
    if (binary.op === BinaryOperator.LogOr) {
      return `${this.whenLabel(binary.left as ExprNode, subject)}, ${
        this.whenLabel(binary.right as ExprNode, subject)
      }`;
    }
    if (binary.op === BinaryOperator.LogAnd) {
      const range = this.rangeCheck(
        binary.left as ExprNode,
        binary.right as ExprNode,
      );
      if (range) return range.replace(/^[^ ]+ /, "");
    }
    return this.generateTyped(
      binary.right as ExprNode,
      this.current.get(subject)?.type,
    );
  }

  private generateTry(n: TryNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    let out = `${pad}try {\n${
      this.generateBlock(n.tryBlock, indentLevel + 1)
    }${pad}}`;
    const clauses = n.catchClauses.length > 0
      ? n.catchClauses
      : [{} as (typeof n.catchClauses)[number]];
    for (const clause of clauses) {
      const type = clause.catchAll || !clause.type
        ? "Throwable"
        : this.typeText(clause.type);
      const body = clause.body ?? n.catchBlock;
      if (!body) continue;
      // The catch parameter is a local of the clause's type: the register may
      // also carry other values elsewhere, so it gets its own family.
      const register = n.catchVariable;
      let variable = kotlinIdentifier(register || "e");
      if (register && !this.parameterNames.has(register)) {
        const families = this.families.get(register) ?? [];
        let info = families.find((family) => family.type === type);
        if (!info) {
          info = {
            register,
            name: families.length === 0
              ? kotlinIdentifier(register)
              : `${kotlinIdentifier(register)}_${families.length + 1}`,
            type,
            writes: 0,
            topLevelWrites: 0,
            declared: true,
            scalar: false,
          };
          families.push(info);
          this.families.set(register, families);
        }
        info.declared = true;
        this.current.set(register, info);
        variable = info.name;
      }
      out += ` catch (${variable}: ${type}) {\n${
        this.generateBlock(body, indentLevel + 1)
      }${pad}}`;
    }
    if (n.finallyBlock) {
      out += ` finally {\n${
        this.generateBlock(n.finallyBlock, indentLevel + 1)
      }${pad}}`;
    }
    return out;
  }

  private monitorCall(stmt: AstNode, name: string): ExprNode | undefined {
    if (stmt.kind !== AstKind.ExprStmt) return undefined;
    const call = (stmt as ExprStmtNode).expr;
    if (call.kind !== AstKind.Call || (call as CallExpr).func !== name) {
      return undefined;
    }
    return (call as CallExpr).args[0];
  }

  /**
   * `monitor-enter x; try { body; monitor-exit x } catch (t) { monitor-exit
   * x; throw t }` and the plain `monitor-enter x; ...; monitor-exit x` both
   * spell `synchronized(x) { body }`.
   */
  private generateSynchronized(
    statements: AstNode[],
    start: number,
    lock: ExprNode,
    indentLevel: number,
  ): { text: string; end: number } | undefined {
    const pad = this.pad(indentLevel);
    const lockText = this.generateExpression(lock);
    const next = statements[start + 1];
    if (next?.kind === AstKind.Try) {
      const region = next as TryNode;
      const releases = (stmt: AstNode): boolean => {
        const exit = this.monitorCall(stmt, "__monitor_exit");
        return !!exit && this.generateExpression(exit) === lockText;
      };
      const body = region.tryBlock.statements.filter((stmt) => !releases(stmt));
      const trailing = body[body.length - 1];
      if (
        trailing?.kind === AstKind.Return && !(trailing as ReturnNode).expr &&
        statements.length === start + 2
      ) {
        body.pop();
      }
      const finallyRest = (region.finallyBlock?.statements ?? []).filter((
        stmt,
      ) => !releases(stmt));
      const block = new BlockNode(region.tryBlock.addrRange, body);
      let text = `${pad}synchronized(${lockText}) {\n${
        this.generateBlock(block, indentLevel + 1)
      }${pad}}`;
      if (region.catchClauses.length > 0 || finallyRest.length > 0) {
        // Other handlers stay as a try around the synchronized body.
        const inner = new TryNode(
          region.addrRange,
          block,
          region.catchVariable,
          region.catchBlock,
          finallyRest.length > 0
            ? new BlockNode(region.addrRange, finallyRest)
            : undefined,
          region.catchClauses,
        );
        text = `${pad}synchronized(${lockText}) {\n${
          this.generateTry(inner, indentLevel + 1)
        }\n${pad}}`;
      }
      return { text, end: start + 1 };
    }
    for (let index = start + 1; index < statements.length; index++) {
      const exit = this.monitorCall(statements[index], "__monitor_exit");
      if (exit && this.generateExpression(exit) === lockText) {
        const block = new BlockNode(
          statements[start].addrRange,
          statements.slice(start + 1, index),
        );
        return {
          text: `${pad}synchronized(${lockText}) {\n${
            this.generateBlock(block, indentLevel + 1)
          }${pad}}`,
          end: index,
        };
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  //  Expressions
  // ---------------------------------------------------------------------------

  public generateExpression(node: ExprNode): string {
    switch (node.kind) {
      case AstKind.Const:
        return this.generateConst(node as ConstExpr);
      case AstKind.EnumConst: {
        const n = node as EnumConstExpr;
        return n.enumName
          ? `${kotlinClassName(n.enumName)}.${kotlinIdentifier(n.name)}`
          : kotlinIdentifier(n.name);
      }
      case AstKind.VarRef:
        return this.generateVarRef(node as VarRefExpr);
      case AstKind.MemberAccess:
        return this.generateMemberAccess(node as MemberAccessExpr);
      case AstKind.ArrayAccess: {
        const n = node as ArrayAccessExpr;
        return `${this.parenthesize(this.generateExpression(n.array))}[${
          this.generateExpression(n.index)
        }]`;
      }
      case AstKind.Unary: {
        const n = node as UnaryExpr;
        const operand = this.generateExpression(n.operand as ExprNode);
        switch (String(n.op)) {
          case "*":
            return `load(${operand})`;
          case "&":
            return operand;
          case "~":
            return `${this.parenthesize(operand)}.inv()`;
          case "!": {
            const inner = n.operand as ExprNode;
            if (inner.kind === AstKind.Binary) {
              const binary = inner as BinaryExpr;
              if (binary.op === BinaryOperator.InstanceOf) {
                return `${
                  this.operand(
                    binary.left as ExprNode,
                    binary,
                    this.generateExpression(binary.left as ExprNode),
                  )
                } !is ${this.generateExpression(binary.right as ExprNode)}`;
              }
              const negated = this.negatedComparison(binary);
              if (negated) return this.generateExpression(negated);
            }
            return `!${this.parenthesize(this.condition(inner))}`;
          }
          default:
            return `${n.op}${this.parenthesize(operand)}`;
        }
      }
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call:
        return this.generateCall(node as CallExpr);
      case AstKind.Cast:
        return this.generateCast(node as CastExpr);
      case AstKind.Deref:
        return `load(${this.generateExpression((node as MemExpr).expr)})`;
      case AstKind.Conditional: {
        const n = node as ConditionalExpr;
        const type = this.valueType(n);
        return `if (${this.condition(n.condition)}) ${
          this.generateTyped(n.whenTrue, type)
        } else ${this.generateTyped(n.whenFalse, type)}`;
      }
      default:
        return "/* unsupported expression */ null";
    }
  }

  private negatedComparison(binary: BinaryExpr): BinaryExpr | undefined {
    const flipped: Partial<Record<BinaryOperator, BinaryOperator>> = {
      [BinaryOperator.Eq]: BinaryOperator.Ne,
      [BinaryOperator.Ne]: BinaryOperator.Eq,
      [BinaryOperator.Lt]: BinaryOperator.Ge,
      [BinaryOperator.Ge]: BinaryOperator.Lt,
      [BinaryOperator.Gt]: BinaryOperator.Le,
      [BinaryOperator.Le]: BinaryOperator.Gt,
    };
    const op = flipped[binary.op];
    if (!op) return undefined;
    const negated = new BinaryExpr(
      binary.addrRange,
      op,
      binary.left as ExprNode,
      binary.right as ExprNode,
      binary.typeInfo,
    );
    (negated as any).javaType = (binary as any).javaType;
    return negated;
  }

  private generateVarRef(n: VarRefExpr): string {
    const alias = this.aliases.get(n.name);
    if (alias) {
      const current = this.current.get(n.name);
      if (current && current !== this.families.get(n.name)?.[0]) {
        this.readNames.add(current.name);
        return current.name;
      }
      return alias;
    }
    if ((n as any).typeName) return this.typeReference((n as any).typeName);
    if ((n as any).staticOwner) {
      return this.typeReference((n as any).staticOwner);
    }
    if ((n as any).singleton) {
      return this.typeReference((n as any).staticOwner ?? n.name);
    }
    if (this.families.has(n.name)) return this.localName(n.name);
    return this.symbolReference(n.name);
  }

  private localName(register: string): string {
    const alias = this.aliases.get(register);
    if (alias) return alias;
    const info = this.current.get(register) ?? this.families.get(register)?.[0];
    const name = info?.name ?? kotlinIdentifier(register);
    this.readNames.add(name);
    return name;
  }

  private generateMemberAccess(n: MemberAccessExpr): string {
    const member = kotlinIdentifier(n.member);
    const objectText = this.generateExpression(n.object);
    const safe = (n as any).safeCall ? "?." : ".";
    if ((n as any).staticField) {
      if (n.member === "INSTANCE" || n.member === "Companion") {
        return objectText;
      }
      const owner = (n.object as any).staticOwner;
      if (
        owner &&
        kotlinSourceType(owner) ===
          kotlinSourceType(this.currentOwnerDescriptor)
      ) return member;
      return `${objectText}.${member}`;
    }
    if (n.member === "length" && this.isArray(n.object)) {
      return `${this.parenthesize(objectText)}${safe}size`;
    }
    if (objectText === "this") {
      const shadowed = [...this.families.values()].some((list) =>
        list.some((info) =>
          info.name === member
        )
      ) ||
        [...this.aliases.values()].includes(member);
      return shadowed ? `this.${member}` : member;
    }
    return `${this.parenthesize(objectText)}${safe}${member}`;
  }

  private isArray(node: ExprNode): boolean {
    const type = this.valueType(node);
    return !!type && (type.endsWith("Array") || type.startsWith("Array<"));
  }

  private generateConst(n: ConstExpr): string {
    if (n.literalKind === "class") {
      return `${this.typeReference(String(n.value))}::class.java`;
    }
    if (typeof n.value === "string") return kotlinStringLiteral(n.value);
    const type = kotlinScalarType(
      (n as any).javaType ?? (n.typeInfo as any)?.name,
    );
    if (type === "Boolean" && (n.value === 0 || n.value === 1)) {
      return n.value === 1 ? "true" : "false";
    }
    if (type === "Char" && Number.isInteger(n.value)) {
      return kotlinCharLiteral(n.value);
    }
    if (type === "Long" && Number.isInteger(n.value)) return `${n.value}L`;
    if (type === "Float") return this.floatLiteral(n.value, true);
    if (type === "Double") return this.floatLiteral(n.value, false);
    if (Number.isNaN(n.value)) return "Double.NaN";
    if (n.value === Infinity) return "Double.POSITIVE_INFINITY";
    if (n.value === -Infinity) return "Double.NEGATIVE_INFINITY";
    if (
      Number.isInteger(n.value) &&
      (n.value > 0x7fffffff || n.value < -0x80000000)
    ) return `${n.value}L`;
    if (!Number.isInteger(n.value)) return this.floatLiteral(n.value, false);
    return String(n.value);
  }

  private floatLiteral(value: number, single: boolean): string {
    if (Number.isNaN(value)) return single ? "Float.NaN" : "Double.NaN";
    if (value === Infinity) {
      return single ? "Float.POSITIVE_INFINITY" : "Double.POSITIVE_INFINITY";
    }
    if (value === -Infinity) {
      return single ? "Float.NEGATIVE_INFINITY" : "Double.NEGATIVE_INFINITY";
    }
    if (single) {
      const short = String(Number(Math.fround(value).toPrecision(7)));
      return `${Number.isInteger(Number(short)) ? `${short}.0` : short}f`;
    }
    return Number.isInteger(value) ? `${value}.0` : String(value);
  }

  /** Kotlin operator precedence; higher binds tighter. */
  private precedenceOf(node: ExprNode): number {
    if (node.kind !== AstKind.Binary) return 100;
    switch ((node as BinaryExpr).op) {
      case BinaryOperator.Mul:
      case BinaryOperator.Div:
      case BinaryOperator.SDiv:
      case BinaryOperator.Mod:
      case BinaryOperator.SMod:
        return 13;
      case BinaryOperator.Add:
      case BinaryOperator.Sub:
        return 12;
      case BinaryOperator.Shl:
      case BinaryOperator.Shr:
      case BinaryOperator.UShr:
      case BinaryOperator.Sar:
      case BinaryOperator.And:
      case BinaryOperator.Or:
      case BinaryOperator.Xor:
        return 10; // infix functions
      case BinaryOperator.InstanceOf:
      case BinaryOperator.In:
        return 8;
      case BinaryOperator.Lt:
      case BinaryOperator.Le:
      case BinaryOperator.Gt:
      case BinaryOperator.Ge:
        return 7;
      case BinaryOperator.Eq:
      case BinaryOperator.Ne:
      case BinaryOperator.StrictEq:
      case BinaryOperator.StrictNe:
        return 6;
      case BinaryOperator.LogAnd:
        return 5;
      case BinaryOperator.LogOr:
        return 4;
      default:
        return 0;
    }
  }

  private operand(
    child: ExprNode,
    parent: ExprNode,
    text: string,
    leftSide = false,
  ): string {
    const childPrecedence = this.precedenceOf(child);
    const parentPrecedence = this.precedenceOf(parent);
    if (
      child.kind === AstKind.Binary && childPrecedence > parentPrecedence &&
      childPrecedence !== 10
    ) {
      return text;
    }
    // Left operands of equal precedence associate naturally: a * b * c.
    if (
      leftSide && child.kind === AstKind.Binary &&
      childPrecedence === parentPrecedence &&
      childPrecedence !== 10 && parentPrecedence !== 6
    ) {
      return text;
    }
    return this.parenthesize(text);
  }

  private generateBinary(n: BinaryExpr): string {
    const left = n.left as ExprNode;
    const right = n.right as ExprNode;
    const l = () => this.operand(left, n, this.generateExpression(left), true);
    const r = () => this.operand(right, n, this.generateExpression(right));
    switch (n.op) {
      case BinaryOperator.InstanceOf:
        return `${l()} is ${this.generateExpression(right)}`;
      case BinaryOperator.In:
        return `${l()} in ${this.generateExpression(right)}`;
      case BinaryOperator.Eq:
      case BinaryOperator.Ne: {
        const truth = this.booleanTruth(n);
        if (truth !== undefined) return truth;
        const leftType = this.valueType(left);
        const rightText = this.isNullComparison(left, right, leftType)
          ? "null"
          : this.operand(right, n, this.generateTyped(right, leftType));
        return `${l()} ${n.op} ${rightText}`;
      }
      case BinaryOperator.Shl:
        return `${l()} shl ${r()}`;
      case BinaryOperator.Sar:
        return `${l()} shr ${r()}`;
      case BinaryOperator.Shr:
      case BinaryOperator.UShr:
        return `${l()} ushr ${r()}`;
      case BinaryOperator.And:
        if (this.isBooleanExpression(left) && this.isBooleanExpression(right)) {
          return `${l()} && ${r()}`;
        }
        return `${l()} and ${r()}`;
      case BinaryOperator.Or:
        if (this.isBooleanExpression(left) && this.isBooleanExpression(right)) {
          return `${l()} || ${r()}`;
        }
        return `${l()} or ${r()}`;
      case BinaryOperator.Xor:
        return `${l()} xor ${r()}`;
      case BinaryOperator.SDiv:
      case BinaryOperator.Div:
        return `${l()} / ${r()}`;
      case BinaryOperator.SMod:
      case BinaryOperator.Mod:
        return `${l()} % ${r()}`;
      case BinaryOperator.Add: {
        const addend = right.kind === AstKind.Const
          ? (right as ConstExpr).value
          : undefined;
        if (typeof addend === "number" && addend < 0) {
          return `${l()} - ${-addend}`;
        }
        return `${l()} + ${
          this.operand(
            right,
            n,
            this.generateTyped(right, this.valueType(left)),
          )
        }`;
      }
      case BinaryOperator.LogAnd: {
        const range = this.rangeCheck(left, right);
        if (range) return range;
        return `${this.parenthesize(this.condition(left))} && ${
          this.parenthesize(this.condition(right))
        }`;
      }
      case BinaryOperator.LogOr:
        return `${this.parenthesize(this.condition(left))} || ${
          this.parenthesize(this.condition(right))
        }`;
      case BinaryOperator.RotL:
        return `${l()}.rotateLeft(${this.generateExpression(right)})`;
      case BinaryOperator.RotR:
        return `${l()}.rotateRight(${this.generateExpression(right)})`;
      case BinaryOperator.SignExt:
        return this.generateExpression(left);
      default:
        return `${l()} ${n.op} ${
          this.operand(
            right,
            n,
            this.generateTyped(right, this.valueType(left)),
          )
        }`;
    }
  }

  /** `a <= x && x < b` is `x in a until b`; `a <= x && x <= b` is `x in a..b`. */
  private rangeCheck(left: ExprNode, right: ExprNode): string | undefined {
    if (left.kind !== AstKind.Binary || right.kind !== AstKind.Binary) {
      return undefined;
    }
    const lower = left as BinaryExpr;
    const upper = right as BinaryExpr;
    // Normalize each side to (x, bound, inclusive).
    const asLower = (
      b: BinaryExpr,
    ): { x: string; bound: ExprNode; inclusive: boolean } | undefined => {
      if (b.op === BinaryOperator.Le && this.varName(b.right)) {
        return {
          x: this.varName(b.right)!,
          bound: b.left as ExprNode,
          inclusive: true,
        };
      }
      if (b.op === BinaryOperator.Lt && this.varName(b.right)) {
        return {
          x: this.varName(b.right)!,
          bound: b.left as ExprNode,
          inclusive: false,
        };
      }
      if (b.op === BinaryOperator.Ge && this.varName(b.left)) {
        return {
          x: this.varName(b.left)!,
          bound: b.right as ExprNode,
          inclusive: true,
        };
      }
      if (b.op === BinaryOperator.Gt && this.varName(b.left)) {
        return {
          x: this.varName(b.left)!,
          bound: b.right as ExprNode,
          inclusive: false,
        };
      }
      return undefined;
    };
    const asUpper = (
      b: BinaryExpr,
    ): { x: string; bound: ExprNode; inclusive: boolean } | undefined => {
      if (b.op === BinaryOperator.Lt && this.varName(b.left)) {
        return {
          x: this.varName(b.left)!,
          bound: b.right as ExprNode,
          inclusive: false,
        };
      }
      if (b.op === BinaryOperator.Le && this.varName(b.left)) {
        return {
          x: this.varName(b.left)!,
          bound: b.right as ExprNode,
          inclusive: true,
        };
      }
      if (b.op === BinaryOperator.Gt && this.varName(b.right)) {
        return {
          x: this.varName(b.right)!,
          bound: b.left as ExprNode,
          inclusive: false,
        };
      }
      if (b.op === BinaryOperator.Ge && this.varName(b.right)) {
        return {
          x: this.varName(b.right)!,
          bound: b.left as ExprNode,
          inclusive: true,
        };
      }
      return undefined;
    };
    const lo = asLower(lower);
    const hi = asUpper(upper);
    if (!lo || !hi || lo.x !== hi.x || !lo.inclusive) return undefined;
    const x = this.localName(lo.x);
    const from = this.generateExpression(lo.bound);
    if (hi.inclusive) {
      return `${x} in ${from}..${this.generateExpression(hi.bound)}`;
    }
    const boundValue = hi.bound.kind === AstKind.Const
      ? (hi.bound as ConstExpr).value
      : undefined;
    if (typeof boundValue === "number") {
      return `${x} in ${from}..${boundValue - 1}`;
    }
    return `${x} in ${from} until ${this.generateExpression(hi.bound)}`;
  }

  /** `b != 0` / `b == 0` on a Boolean is `b` / `!b`. */
  private booleanTruth(n: BinaryExpr): string | undefined {
    const left = n.left as ExprNode;
    const right = n.right as ExprNode;
    if (right.kind !== AstKind.Const || (right as ConstExpr).value !== 0) {
      return undefined;
    }
    if (!this.isBooleanExpression(left)) return undefined;
    const text = this.generateExpression(left);
    return n.op === BinaryOperator.Ne ? text : `!${this.parenthesize(text)}`;
  }

  private isNullComparison(
    left: ExprNode,
    right: ExprNode,
    leftType: string | undefined,
  ): boolean {
    if (right.kind !== AstKind.Const || (right as ConstExpr).value !== 0) {
      return false;
    }
    if (leftType?.endsWith("?")) return true;
    if (leftType) return !SCALARS.has(leftType) && leftType !== "Any";
    const info = left.typeInfo as any;
    return !!(info?.isPointer || info?.isArray);
  }

  /** Wrap compound expressions so infix precedence never changes meaning. */
  private parenthesize(text: string): string {
    if (/^-?[A-Za-z0-9_$.`]+$/.test(text)) return text;
    if (/^"(?:[^"\\]|\\.)*"$/.test(text) || /^'(?:[^'\\]|\\.)*'$/.test(text)) {
      return text;
    }
    if (
      /^!?[A-Za-z_][\w.`]*(?:\?\.|\.)?[\w`]*\((?:[^()]|\([^()]*\))*\)(?:\.[\w`]+(?:\([^()]*\))?)*$/
        .test(text)
    ) return text;
    if (/^[\w.`]+\[[^\]]*\]$/.test(text)) return text;
    if (/^\(.*\)$/.test(text) && this.balanced(text.slice(1, -1))) return text;
    const chain = text.match(/^(\(.*?\))((?:\??\.[\w`]+(?:\([^()]*\))?)+)$/);
    if (chain && this.balanced(chain[1].slice(1, -1))) return text;
    return `(${text})`;
  }

  private balanced(text: string): boolean {
    let depth = 0;
    for (const ch of text) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (depth < 0) return false;
    }
    return depth === 0;
  }

  private condition(expr: ExprNode): string {
    const text = this.generateExpression(expr);
    if (this.isBooleanExpression(expr)) return text;
    if (
      this.isNullComparison(
        expr,
        new ConstExpr(expr.addrRange, 0),
        this.valueType(expr),
      )
    ) {
      return `${text} != null`;
    }
    return `${text} != 0`;
  }

  private isBooleanOperator(op: BinaryOperator): boolean {
    return [
      BinaryOperator.Eq,
      BinaryOperator.Ne,
      BinaryOperator.Lt,
      BinaryOperator.Le,
      BinaryOperator.Gt,
      BinaryOperator.Ge,
      BinaryOperator.LogAnd,
      BinaryOperator.LogOr,
      BinaryOperator.InstanceOf,
    ].includes(op);
  }

  private isBooleanExpression(expr: ExprNode): boolean {
    if (expr.kind === AstKind.Binary) {
      return this.isBooleanOperator((expr as BinaryExpr).op) ||
        (expr as any).javaType === "boolean";
    }
    if (expr.kind === AstKind.Unary) {
      return String((expr as UnaryExpr).op) === "!";
    }
    if (expr.kind === AstKind.Call) {
      const method = parseJavaMethodDescriptor((expr as CallExpr).func);
      if (method) return method.returnDescriptor === "Z";
    }
    return this.valueType(expr) === "Boolean";
  }

  private generateCast(n: CastExpr): string {
    const source = n.expr as ExprNode;
    if (source.kind === AstKind.Const && (source as ConstExpr).value === 0) {
      return "null";
    }
    const inner = this.generateExpression(source);
    const target = kotlinSourceType(n.toType?.name);
    const scalar = kotlinScalarType(target);
    if (scalar && scalar !== "Boolean") {
      return `${this.parenthesize(inner)}.to${scalar}()`;
    }
    if ((n as any).safeCast) {
      return `${this.parenthesize(inner)} as? ${
        this.typeText(n.toType?.name || "Any")
      }`;
    }
    const sourceType = this.valueType(source)?.replace(/\?$/, "");
    if (sourceType && this.isSupertype(target, sourceType)) return inner;
    const subject = this.varName(source);
    if (subject && this.smartCasts.get(subject) === target) return inner;
    const type = this.typeText(n.toType?.name || "Any");
    return `${this.parenthesize(inner)} as ${type}`;
  }

  /** Upcasts Kotlin performs implicitly. */
  private isSupertype(target: string, source: string): boolean {
    return isKotlinUpcast(target, source);
  }

  // ---------------------------------------------------------------------------
  //  Calls
  // ---------------------------------------------------------------------------

  private generateCall(n: CallExpr): string {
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

  private generateSpecialCall(n: CallExpr): string | undefined {
    const args = n.args;
    switch (n.func) {
      case "__string_template":
        return this.generateTemplate(args);
      case "__elvis":
        return `${this.generateExpression(args[0])} ?: ${
          this.generateTyped(args[1], this.valueType(args[0]))
        }`;
      case "__not_null":
        return `${this.parenthesize(this.generateExpression(args[0]))}!!`;
      case "__compare":
        return `${
          this.parenthesize(this.generateExpression(args[0]))
        }.compareTo(${this.generateExpression(args[1])})`;
      case "__hash_code":
        return `${
          this.parenthesize(this.generateExpression(args[0]))
        }.hashCode()`;
      case "__uninitialized_property":
        return `UninitializedPropertyAccessException("lateinit property ${
          (args[0] as ConstExpr)?.value ?? "?"
        } has not been initialized")`;
      case "__monitor_enter":
        return `monitorEnter(${this.generateExpression(args[0])})`;
      case "__monitor_exit":
        return `monitorExit(${this.generateExpression(args[0])})`;
      case "__const_string":
        return `/* string @ ${this.generateExpression(args[0])} */ ""`;
      case "__fill_array_data":
        return this.generateExpression(args[0]);
      default:
        return undefined;
    }
  }

  private generateTemplate(parts: ExprNode[]): string {
    let out = '"';
    for (const part of parts) {
      if (part.kind === AstKind.Const) {
        const constant = part as ConstExpr;
        if (typeof constant.value === "string") {
          out += kotlinStringLiteral(constant.value).slice(1, -1);
          continue;
        }
        const typed = this.generateTyped(part, this.valueType(part));
        if (/^'.*'$/.test(typed)) {
          const inner = typed.slice(1, -1);
          out += inner === '"' ? '\\"' : inner === "$" ? "\\$" : inner;
        } else {
          out += typed.replace(/[LfF]$/, "");
        }
        continue;
      }
      const text = this.generateExpression(part);
      out += /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? `$${text}` : `\${${text}}`;
    }
    return out + '"';
  }

  private generateAllocation(call: CallExpr): string {
    const descriptor = call.allocationType!;
    if ((call as any).constructed) {
      const descriptors: string[] = (call as any).constructorDescriptors ?? [];
      const args = call.args.map((arg, index) =>
        this.generateTyped(arg, kotlinSourceType(descriptors[index]))
      );
      const lambda = /\$\$(?:ExternalSynthetic)?Lambda|\$Lambda\$/.test(
        descriptor,
      );
      const suffix = lambda ? " /* lambda */" : "";
      return `${this.typeReference(descriptor)}(${args.join(", ")})${suffix}`;
    }
    if ((call as any).arrayLiteral) {
      const element = descriptor.replace(/^\[/, "");
      const scalar = kotlinScalarType(kotlinSourceType(element));
      const typed = call.args.map((arg) =>
        this.generateTyped(arg, kotlinSourceType(element))
      );
      if (scalar && element.length === 1) {
        return `${scalar.toLowerCase()}ArrayOf(${typed.join(", ")})`;
      }
      return `arrayOf(${typed.join(", ")})`;
    }
    const args = call.args.map((arg) => this.generateExpression(arg));
    if (descriptor.startsWith("[")) {
      const element = descriptor.slice(1);
      const scalar = kotlinScalarType(kotlinSourceType(element));
      if (scalar && element.length === 1) {
        return `${scalar}Array(${args[0] || "0"})`;
      }
      return `arrayOfNulls<${this.typeText(element)}>(${args[0] || "0"})`;
    }
    return `${this.typeReference(descriptor)}(${args.join(", ")})`;
  }

  /** Receiver-less rendering of static, facade, boxing and property calls. */
  private generateMethodCall(
    call: CallExpr,
    method: JavaMethodDescriptor,
  ): string {
    const kind = String(call.callKind || "").toLowerCase();
    const isConstructor = method.name === "<init>";
    const isStatic = kind.includes("static") ||
      (!kind && call.args.length === method.parameterTypes.length);
    const { receiver, args: logical } = this.logicalArgs(
      call,
      method,
      isStatic,
    );
    const safe = (call as any).safeCall ? "?." : ".";
    let argTexts = logical.map((arg, index) =>
      this.generateTyped(
        arg,
        kotlinSourceType(method.parameterDescriptors[index]),
      )
    );
    let name = kotlinIdentifier(method.name);

    // `f$default(receiver, args..., mask, marker)`: the mask bit i set means
    // parameter i (receiver excluded) took its declared default. The result
    // is an ordinary call on the receiver with the explicit arguments.
    const defaulted = method.name.match(/^(.*)\$default$/);
    if (defaulted && logical.length >= 3 && isStatic) {
      const mask = logical[logical.length - 2];
      const bits = mask.kind === AstKind.Const
        ? Number((mask as ConstExpr).value)
        : NaN;
      if (Number.isFinite(bits)) {
        const real = argTexts.slice(1, -2);
        const kept: string[] = [];
        real.forEach((text, index) => {
          if ((bits & (1 << index)) === 0) kept.push(text);
        });
        const receiverText = this.generateExpression(
          this.stripCasts(logical[0]),
        );
        const target = receiverText === "this"
          ? ""
          : `${this.parenthesize(receiverText)}.`;
        return `${target}${kotlinIdentifier(defaulted[1])}(${kept.join(", ")})`;
      }
    }
    const args = argTexts.join(", ");

    if (isConstructor) {
      const receiverText = receiver
        ? this.generateExpression(receiver)
        : undefined;
      if (receiverText === "this") {
        return method.owner === this.currentOwner
          ? `this(${args})`
          : `super(${args})`;
      }
      return `${this.typeReference(method.owner)}(${args})`;
    }

    const boxing = kotlinBoxingCall(method.owner, method.name);
    if (boxing === "box" && logical.length === 1) return argTexts[0];
    if (boxing === "unbox" && receiver) {
      const target = kotlinSourceType(method.returnDescriptor);
      // `(x as Number).intValue()` is `x as Int`.
      const bare = receiver.kind === AstKind.Cast &&
          kotlinSourceType((receiver as CastExpr).toType?.name) === "Number"
        ? (receiver as CastExpr).expr as ExprNode
        : receiver;
      const receiverType = this.valueType(bare)?.replace(/\?$/, "");
      const receiverText = this.generateExpression(bare);
      if (receiverType === target) return receiverText;
      return receiverType === "Number" || receiverType === "Any" ||
          !receiverType
        ? `${this.parenthesize(receiverText)} as ${target}`
        : `${this.parenthesize(receiverText)}.to${target}()`;
    }
    if (
      method.owner === "java.lang.String" && method.name === "valueOf" &&
      logical.length === 1
    ) {
      return `${this.parenthesize(argTexts[0])}.toString()`;
    }
    if (
      method.owner === "java.lang.String" && method.name === "length" &&
      receiver
    ) {
      return `${
        this.parenthesize(this.generateExpression(receiver))
      }${safe}length`;
    }
    if (
      /^java\.util\.(?:List|Collection|Set|Map|ArrayList|HashMap|HashSet)$/
        .test(method.owner) &&
      method.name === "size" && receiver
    ) {
      return `${
        this.parenthesize(this.generateExpression(receiver))
      }${safe}size`;
    }
    if (
      method.owner !== "java.lang.String" && receiver && logical.length === 0 &&
      (method.name === "ordinal" || method.name === "name") &&
      method.parameterDescriptors.length === 0
    ) {
      return `${this.receiverPrefix(receiver, safe)}${method.name}`;
    }
    if (
      method.owner === "java.lang.String" && method.name === "toUpperCase" &&
      receiver && logical.length <= 1
    ) {
      return `${this.receiverPrefix(receiver, safe)}uppercase()`;
    }
    if (
      method.owner === "java.lang.String" && method.name === "toLowerCase" &&
      receiver && logical.length <= 1
    ) {
      return `${this.receiverPrefix(receiver, safe)}lowercase()`;
    }

    if (kind.includes("super")) return `super.${name}(${args})`;
    if (receiver) {
      return `${this.receiverPrefix(receiver, safe)}${name}(${args})`;
    }

    // Static call.
    if (isKotlinFacadeClass(method.owner)) {
      const infix = kotlinInfixFunction(method.name);
      if (infix && argTexts.length === 2) {
        return `${this.parenthesize(argTexts[0])} ${infix} ${
          this.parenthesize(argTexts[1])
        }`;
      }
      if (isKotlinTopLevelFunction(method.name) || argTexts.length === 0) {
        return `${name}(${this.spreadVarargs(logical, argTexts, method)})`;
      }
      // Extension function: the first argument is the receiver.
      return `${this.parenthesize(argTexts[0])}.${name}(${
        argTexts.slice(1).join(", ")
      })`;
    }
    if (this.humanizeSymbols && this.isFileFacade(method.owner)) {
      return `${name}(${args})`;
    }
    if (method.owner === this.currentOwner) return `${name}(${args})`;
    return `${this.typeReference(method.owner)}.${name}(${args})`;
  }

  private receiverPrefix(receiver: ExprNode, safe: string): string {
    const text = this.generateExpression(receiver);
    if (text === "this") return "";
    return `${this.parenthesize(text)}${safe}`;
  }

  /** `listOf(arrayOf("a", "b"))` is `listOf("a", "b")`. */
  private spreadVarargs(
    logical: ExprNode[],
    argTexts: string[],
    method: JavaMethodDescriptor,
  ): string {
    const last = method.parameterDescriptors.length - 1;
    if (last < 0 || !method.parameterDescriptors[last].startsWith("[")) {
      return argTexts.join(", ");
    }
    const value = logical[last];
    const literal = value?.kind === AstKind.Call && (value as any).arrayLiteral
      ? value as CallExpr
      : undefined;
    if (!literal) return argTexts.join(", ");
    const element = literal.allocationType!.replace(/^\[/, "");
    const spread = literal.args.map((arg) =>
      this.generateTyped(arg, kotlinSourceType(element))
    );
    return [...argTexts.slice(0, last), ...spread].join(", ");
  }

  private logicalArgs(
    call: CallExpr,
    method: JavaMethodDescriptor,
    isStatic = String(call.callKind || "").toLowerCase().includes("static") ||
      (!call.callKind && call.args.length === method.parameterTypes.length),
  ): { receiver?: ExprNode; args: ExprNode[] } {
    const raw = [...call.args];
    const receiver = method.name === "<init>" || !isStatic
      ? raw.shift()
      : undefined;
    const args: ExprNode[] = [];
    for (const descriptor of method.parameterDescriptors) {
      const value = raw.shift();
      if (value) args.push(value);
      if (descriptor === "J" || descriptor === "D") raw.shift();
    }
    args.push(...raw);
    return { receiver, args };
  }

  private allocationStatement(node: AstNode): {
    name: string;
    statement: AssignmentNode | VariableDeclNode;
    allocation: CallExpr;
  } | undefined {
    let name: string | undefined;
    let value: AstNode | undefined;
    if (node.kind === AstKind.VariableDecl) {
      name = (node as VariableDeclNode).name;
      value = (node as VariableDeclNode).initializer;
    } else if (
      node.kind === AstKind.Assignment &&
      (node as AssignmentNode).target.kind === AstKind.VarRef
    ) {
      name = ((node as AssignmentNode).target as VarRefExpr).name;
      value = (node as AssignmentNode).value;
    }
    if (!name || value?.kind !== AstKind.Call) return undefined;
    const call = value as CallExpr;
    if (
      !call.allocationType || call.allocationType.startsWith("[") ||
      (call as any).arrayLiteral
    ) return undefined;
    if ((call as any).constructed) return undefined;
    return {
      name,
      statement: node as AssignmentNode | VariableDeclNode,
      allocation: call,
    };
  }

  private constructorStatement(
    node: AstNode,
  ): { call: CallExpr; method: JavaMethodDescriptor } | undefined {
    if (node.kind !== AstKind.ExprStmt) return undefined;
    const expression = (node as ExprStmtNode).expr;
    if (expression.kind !== AstKind.Call) return undefined;
    const method = parseJavaMethodDescriptor((expression as CallExpr).func);
    return method?.name === "<init>"
      ? { call: expression as CallExpr, method }
      : undefined;
  }

  private generateAllocationStatement(
    statement: AssignmentNode | VariableDeclNode,
    allocation: CallExpr,
    indentLevel: number,
    expression = this.generateAllocation(allocation),
  ): string | undefined {
    const pad = this.pad(indentLevel);
    const name = statement.kind === AstKind.VariableDecl
      ? (statement as VariableDeclNode).name
      : this.varName((statement as AssignmentNode).target);
    if (!name) {
      return `${pad}${
        this.generateExpression(
          (statement as AssignmentNode).target as ExprNode,
        )
      } = ${expression}`;
    }
    const type = kotlinSourceType(allocation.allocationType);
    const info = this.familyFor(name, type, false);
    this.current.set(name, info);
    if (this.parameterNames.has(name)) {
      return `${pad}${this.localName(name)} = ${expression}`;
    }
    if (this.pass === 2 && !this.readNames.has(info.name)) {
      // An unread allocation still runs its constructor.
      return `${pad}${expression}`;
    }
    if (info.declared && this.inScope(info)) {
      return `${pad}${info.name} = ${expression}`;
    }
    info.declared = true;
    info.declaredIn = this.currentList;
    return `${pad}${
      info.writes > 1 ? "var" : "val"
    } ${info.name} = ${expression}`;
  }

  // ---------------------------------------------------------------------------
  //  Names and types
  // ---------------------------------------------------------------------------

  /** Kotlin type text for a descriptor or Java class name in signatures. */
  private typeText(
    descriptorOrName: string | undefined,
    nullable = false,
  ): string {
    const spelled = kotlinSourceType(descriptorOrName, nullable);
    if (!this.humanizeSymbols) return spelled;
    const suffix = spelled.endsWith("?") ? "?" : "";
    const generic = spelled.replace(/\?$/, "").match(/^(.*?)(<.*>)?$/);
    const base = generic?.[1] ?? spelled;
    const params = (generic?.[2] ?? "").replace(
      /[A-Za-z_][\w.]*/g,
      (name) => this.simpleTypeName(name),
    );
    return `${this.simpleTypeName(base)}${params}${suffix}`;
  }

  private typeReference(descriptorOrName: string): string {
    const spelled = kotlinSourceType(descriptorOrName).replace(/<[^>]*>$/, "");
    return this.humanizeSymbols ? this.simpleTypeName(spelled) : spelled;
  }

  /** Kotlin source names types simply and imports the rest. */
  private simpleTypeName(qualified: string): string {
    if (!qualified.includes(".")) return qualified;
    const parts = qualified.split(".");
    // Synthetic lambda classes keep their JVM spelling: they have no source.
    const synthetic = parts.findIndex((part) =>
      /ExternalSyntheticLambda|^Lambda$/.test(part)
    );
    if (synthetic > 0) {
      return `\`${parts.slice(synthetic - 1).join("$$")}\``;
    }
    // Keep nested class chains (`Shape.Circle`): a package segment is
    // lowercase, a class segment starts uppercase.
    const firstClass = parts.findIndex((part) => /^[A-Z]/.test(part));
    return firstClass >= 0
      ? parts.slice(firstClass).join(".")
      : parts[parts.length - 1];
  }

  private isFileFacade(owner: string): boolean {
    return /Kt$/.test(owner.split(".").pop() || "");
  }

  private callableName(raw: string): string {
    let name = raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
    if (this.humanizeSymbols) {
      const marker = name.lastIndexOf(".method.");
      if (marker >= 0) name = name.slice(marker + 8);
    }
    return name.split(".").map(kotlinIdentifier).join(".");
  }

  private symbolReference(raw: string): string {
    return raw.replace(/^(?:sym\.)?(?:imp\.)?/, "").split(".").map(
      kotlinIdentifier,
    ).join(".");
  }

  private modifiers(
    rawName: string,
    isStatic: boolean,
    isConstructor: boolean,
    method: JavaMethodDescriptor | undefined,
  ): string {
    const out: string[] = [];
    if (this.hasFlag(rawName, "private")) out.push("private");
    else if (this.hasFlag(rawName, "protected")) out.push("protected");
    if (this.hasFlag(rawName, "abstract")) out.push("abstract");
    const name = method?.name || "";
    if (!isConstructor && !isStatic && !this.hasFlag(rawName, "private")) {
      const isFinal = this.hasFlag(rawName, "final");
      if (!isFinal && (OVERRIDE_NAMES.has(name) || /^on[A-Z]/.test(name))) {
        out.push("override");
      } else if (
        !isFinal && !this.hasFlag(rawName, "abstract") &&
        !this.hasFlag(rawName, "synthetic") &&
        !this.hasFlag(rawName, "bridge")
      ) out.push("open");
    }
    return out.length > 0 ? out.join(" ") + " " : "";
  }

  private hasFlag(name: string, flag: string): boolean {
    return new RegExp(`(?:^|\\.)${flag}(?:\\.|$)`).test(name);
  }

  private ownerFromFlag(raw: string): string {
    const marker = raw.lastIndexOf(".method.");
    if (marker < 0) return "Decompiled";
    const owner = raw.slice(0, marker).split(".").pop() || "Decompiled";
    return owner.replace(/^L/, "").replace(/_/g, ".");
  }

  private methodFromFlag(raw: string): string {
    const marker = raw.lastIndexOf(".method.");
    if (marker < 0) return raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
    let name = raw.slice(marker + 8);
    const descriptor = name.search(/_(?:[ZBCSIJFDV]|L[A-Za-z0-9_$])/);
    if (descriptor >= 0) name = name.slice(0, descriptor);
    return name.replace(/_+$/, "");
  }

  private descriptorFromCType(name: string | undefined): string {
    switch (kotlinSourceType(name)) {
      case "Unit":
        return "V";
      case "Boolean":
        return "Z";
      case "Long":
        return "J";
      case "Double":
        return "D";
      case "Float":
        return "F";
      case "Char":
        return "C";
      case "Byte":
        return "B";
      case "Short":
        return "S";
      case "String":
        return "Ljava/lang/String;";
      default:
        return "I";
    }
  }

  private varName(node: AstNode | undefined): string | undefined {
    return node?.kind === AstKind.VarRef
      ? (node as VarRefExpr).name
      : undefined;
  }

  private countRefs(node: any, name: string): number {
    if (!node || typeof node !== "object") return 0;
    if (Array.isArray(node)) {
      return node.reduce((sum, item) => sum + this.countRefs(item, name), 0);
    }
    let count = node.kind === AstKind.VarRef && node.name === name ? 1 : 0;
    for (const [key, value] of Object.entries(node)) {
      if (key === "addrRange" || key === "typeInfo") continue;
      if (value && typeof value === "object") {
        count += this.countRefs(value, name);
      }
    }
    return count;
  }

  private singleLineComment(text: string): string {
    return text.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  }

  private pad(indentLevel: number): string {
    return " ".repeat(indentLevel * this.indentSize);
  }
}
