import { renderBoolean } from "./BooleanLiterals.ts";
import { namedIntegerLimit } from "./IntegerLimits.ts";
// C# backend for CLR/CIL and IL2CPP decompilation.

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
  nullishKind,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  localFacts,
  storeAddressExpression,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator, type FunctionParameter } from "../ir/IRTypes.ts";
import { booleanValue, isBooleanShaped } from "../ast/Condition.ts";
import {
  csharpIdentifier,
  type CSharpMethodSignature,
  csharpQualifiedName,
  csharpSimpleTypeName,
  csharpSourceType,
  managedArguments,
  managedReceiverSlots,
  parseCSharpMethodSignature,
} from "../semantics/CSharpTypes.ts";
import { isRegisterCallTarget } from "../utils/SymbolName.ts";
import { il2cppMethodDisplayName } from "../semantics/Il2Cpp.ts";
import { analyzeDartConstants } from "../semantics/DartSmi.ts";
import { decodeSmi } from "../semantics/DartTypes.ts";

/** `(a == b)` -> `a == b` when one pair of parentheses spans the text. */
function unwrapParentheses(text: string): string {
  if (!text.startsWith("(") || !text.endsWith(")")) return text;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0 && i < text.length - 1) return text;
  }
  return text.slice(1, -1);
}

export type CSharpMethodResolver = (addr: number) => string | undefined;

export class CSharpCodeGenerator implements CodeGenerator {
  private indentSize = 4;
  private returnType = "void";
  private currentOwner = "";
  private il2cpp = false;
  private callOwners = new Set<string>();
  private aliases = new Map<string, string>();
  private variableTypes = new Map<string, string>();
  private declared = new Set<string>();
  private constructorCall?: AstNode;
  /** Dart AOT snapshot: constants follow Smi tagging (see DartSmi). */
  private dartRaw = new Set<ConstExpr>();
  private dartHex = new Set<ConstExpr>();
  /** > 0 inside an address or arithmetic operand: no Smi decoding. */
  private machineIntDepth = 0;
  /** > 0 inside a bitwise operand: keys and masks print in hex. */
  private bitwiseDepth = 0;

  constructor(
    private humanizeSymbols = true,
    private methodResolver?: CSharpMethodResolver,
    private dartSnapshot = false,
  ) {}

  private machineInt(expression: ExprNode, bitwise = false): string {
    this.machineIntDepth++;
    if (bitwise) this.bitwiseDepth++;
    try {
      return this.generateExpression(expression);
    } finally {
      this.machineIntDepth--;
      if (bitwise) this.bitwiseDepth--;
    }
  }

  generatePreamble(): string {
    const owner = this.currentOwner.split("<", 1)[0];
    const namespace = owner.split(".").slice(0, -1).join(".");
    const imports = new Set(["System"]);
    for (
      const type of [
        this.returnType,
        ...this.variableTypes.values(),
        ...this.callOwners,
      ]
    ) {
      // Include namespaces of generic arguments as well as the outer type.
      for (const [name] of type.matchAll(/@?\w+(?:\.@?\w+)+/g)) {
        imports.add(name.slice(0, name.lastIndexOf(".")));
      }
    }
    imports.delete(namespace);
    return [
      [...imports].sort().map((name) => `using ${name};`).join("\n"),
      namespace ? `namespace ${namespace};` : "",
    ].filter(Boolean).join("\n\n");
  }

  generateFunction(fn: FunctionNode): string {
    const sig = fn.signature;
    const rawMethod = this.methodResolver?.(fn.addrRange?.[0]) ?? fn.name;
    const method = parseCSharpMethodSignature(rawMethod);
    const isConstructor = !!method?.isConstructor ||
      this.hasFlag(fn.name, "constructor");
    const isStaticConstructor = !!method?.isStaticConstructor;
    const isStatic = method
      ? !method.isInstance
      : this.hasFlag(fn.name, "static");
    this.currentOwner = method?.owner || "";
    this.il2cpp = !!il2cppMethodDisplayName(fn.name);
    this.callOwners.clear();
    this.returnType = isConstructor || isStaticConstructor
      ? "void"
      : method?.returnType ?? csharpSourceType(sig.returnType);
    this.aliases.clear();
    this.variableTypes.clear();
    this.declared.clear();
    this.constructorCall = undefined;
    if (this.dartSnapshot) {
      const consts = analyzeDartConstants(fn);
      this.dartRaw = consts.raw;
      this.dartHex = consts.bitwise;
    }

    // A parameter's ABI register is only its name while it still holds the
    // argument; native code (unlike CIL's a0..aN) reuses it as a scratch.
    const { assigned: reassigned, declarations } = localFacts(fn.body);
    for (const local of declarations.values()) {
      if (local.initializer) reassigned.add(local.name);
    }
    const storageOf = (parameter?: FunctionParameter): string | undefined => {
      const storage = parameter?.storage;
      return typeof storage === "string" && !reassigned.has(storage)
        ? storage
        : undefined;
    };
    const machineParams = [...(sig.parameters || [])];
    let managedSlot = 0;
    if (method?.isInstance) {
      const receiver = machineParams.shift();
      this.alias("a0", "this", method.owner);
      if (receiver) {
        this.alias(receiver.name, "this", method.owner);
        this.alias(storageOf(receiver), "this", method.owner);
      }
      managedSlot++;
    }

    const params = method
      ? method.parameters.map((parameter, index) => {
        const source = machineParams[index];
        const rawName = parameter.name || source?.name || `arg${index}`;
        const name = csharpIdentifier(rawName);
        const type = parameter.type;
        this.alias(rawName, name, type);
        this.alias(source?.name, name, type);
        this.alias(storageOf(source), name, type);
        this.alias(`a${managedSlot++}`, name, type);
        this.declared.add(name);
        return `${parameter.byRef ? "ref " : ""}${type} ${name}`;
      })
      : machineParams.map((parameter, index) => {
        const rawName = parameter.name || `arg${index}`;
        const name = csharpIdentifier(rawName);
        const type = csharpSourceType(parameter.type);
        this.alias(rawName, name, type);
        this.alias(storageOf(parameter), name, type);
        this.declared.add(name);
        return `${type} ${name}`;
      });

    // Managed call signatures carry exact ref/out element types. Seed local
    // declarations before rendering so a recovered `l1 = 0; M(ref l1)` is
    // emitted as `bool l1 = false`, not as a dynamic or integer local that C#
    // cannot legally pass by reference.
    this.collectByRefLocalTypes(fn.body);

    const name = isConstructor || isStaticConstructor
      ? csharpSimpleTypeName(method?.owner || this.ownerFromFlag(fn.name))
      : csharpMemberName(method?.name || this.methodFromFlag(fn.name));
    const modifiers = this.methodModifiers(
      fn.name,
      isStatic,
      isConstructor,
      isStaticConstructor,
    );
    const returnPrefix = isConstructor || isStaticConstructor
      ? ""
      : `${this.returnType} `;
    const constructorInitializer = isConstructor
      ? this.constructorInitializer(fn.body)
      : "";

    let output = "";
    if (fn.annotation) {
      output += `// ${this.singleLineComment(fn.annotation)}\n`;
    }
    output += `${modifiers}${returnPrefix}${name}(${
      params.join(", ")
    })${constructorInitializer} {\n`;
    output += this.generateBlock(fn.body, 1);
    output += "}\n";
    return output;
  }

  generateBlock(block: BlockNode, indentLevel: number): string {
    const statements = block.statements.filter((statement) =>
      statement !== this.constructorCall
    );
    return statements.map((statement) =>
      this.generateStatement(statement, indentLevel)
    ).filter(Boolean).join("\n") + (statements.length ? "\n" : "");
  }

  generateStatement(node: AstNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    switch (node.kind) {
      case AstKind.VariableDecl: {
        const declaration = node as VariableDeclNode;
        const initializer = declaration.initializer as ExprNode | undefined;
        const parameterAlias = this.aliases.get(declaration.name);
        if (parameterAlias && this.declared.has(parameterAlias)) {
          if (!initializer) return "";
          const parameterType = this.variableTypes.get(declaration.name) ||
            this.variableTypes.get(parameterAlias) || "object";
          return `${pad}${parameterAlias} = ${
            this.assignmentValue(parameterType, initializer)
          };`;
        }
        const known = this.variableTypes.get(declaration.name);
        const inferred = known || this.expressionType(initializer);
        const explicit = csharpSourceType(declaration.typeInfo);
        const type = !known && !initializer && /^l\d+$/.test(declaration.name)
          ? "dynamic"
          : initializer && (!inferred || explicit === "object")
          ? "var"
          : inferred || explicit;
        const name = this.declareVariable(
          declaration.name,
          inferred || explicit,
        );
        const value = initializer
          ? ` = ${this.assignmentValue(inferred || explicit, initializer)}`
          : "";
        return `${pad}${type} ${name}${value};`;
      }
      case AstKind.Assignment: {
        const assignment = node as AssignmentNode;
        const valueExpr = assignment.value as ExprNode;
        const targetExpr = assignment.target as ExprNode;
        const targetType = this.expressionType(targetExpr);
        const valueType = this.expressionType(valueExpr);
        const value = this.assignmentValue(
          targetType || valueType || "object",
          valueExpr,
        );
        const address = storeAddressExpression(targetExpr);
        if (address) {
          return `${pad}Store(${this.machineInt(address)}, ${value});`;
        }
        if (assignment.target.kind === AstKind.VarRef) {
          return this.generateVariableAssignment(
            (assignment.target as VarRefExpr).name,
            value,
            targetType || valueType,
            indentLevel,
          );
        }
        return `${pad}${
          this.generateExpression(assignment.target as ExprNode)
        } = ${value};`;
      }
      case AstKind.Return: {
        const result = node as ReturnNode;
        if (this.returnType === "void") {
          if (result.expr?.kind === AstKind.Call) {
            return `${pad}${
              this.generateExpression(result.expr as ExprNode)
            };\n${pad}return;`;
          }
          return `${pad}return;`;
        }
        return result.expr
          ? `${pad}return ${
            unwrapParentheses(
              this.assignmentValue(this.returnType, result.expr as ExprNode),
            )
          };`
          : `${pad}return default;`;
      }
      case AstKind.ExprStmt: {
        const expression = (node as ExprStmtNode).expr as ExprNode;
        const text = this.generateExpression(expression);
        return expression.kind === AstKind.Call
          ? `${pad}${text};`
          : `${pad}// ${this.singleLineComment(text)};`;
      }
      case AstKind.If: {
        const branch = node as IfNode;
        let output = `${pad}if (${
          this.condition(branch.condition as ExprNode)
        }) {\n`;
        output += this.generateBlock(branch.thenBlock, indentLevel + 1);
        output += `${pad}}`;
        if (branch.elseBlock) {
          output += ` else {\n${
            this.generateBlock(branch.elseBlock, indentLevel + 1)
          }${pad}}`;
        }
        return output;
      }
      case AstKind.Loop:
        return this.generateLoop(node as LoopNode, indentLevel);
      case AstKind.Switch:
        return this.generateSwitch(node as SwitchNode, indentLevel);
      case AstKind.SwitchCase:
        return this.generateCase(node as SwitchCase, indentLevel);
      case AstKind.Label:
        return `${pad}${csharpIdentifier((node as LabelNode).name)}: ;`;
      case AstKind.Goto:
        return `${pad}goto ${csharpIdentifier((node as GotoNode).label)};`;
      case AstKind.Break:
        return `${pad}break;`;
      case AstKind.Continue:
        return `${pad}continue;`;
      default:
        return `${pad}// Unsupported statement: ${AstKind[node.kind]}`;
    }
  }

  generateExpression(node: ExprNode, _indentLevel = 0): string {
    const literal = nullishKind(node);
    if (literal) return literal === "null" ? "null" : "__reflow_undefined";
    switch (node.kind) {
      case AstKind.Const:
        return this.generateConst(node as ConstExpr);
      case AstKind.EnumConst: {
        const value = node as EnumConstExpr;
        return value.enumName
          ? `${csharpSourceType(value.enumName)}.${
            csharpIdentifier(value.name)
          }`
          : csharpIdentifier(value.name);
      }
      case AstKind.VarRef: {
        const variable = node as VarRefExpr;
        const name = variable.name;
        if (variable.typeReference) {
          return csharpSourceType(name);
        }
        return this.aliases.get(name) ?? this.symbolReference(name);
      }
      case AstKind.MemberAccess: {
        const member = node as MemberAccessExpr;
        return `${this.generateExpression(member.object)}.${
          csharpIdentifier(member.member)
        }`;
      }
      case AstKind.ArrayAccess: {
        const access = node as ArrayAccessExpr;
        return `${this.generateExpression(access.array)}[${
          this.generateExpression(access.index)
        }]`;
      }
      case AstKind.Unary: {
        const unary = node as UnaryExpr;
        if (String(unary.op) === "*") {
          return `Load(${this.machineInt(unary.operand as ExprNode)})`;
        }
        const operand = this.generateExpression(unary.operand as ExprNode);
        if (String(unary.op) === "&") return operand;
        return `(${unary.op}${operand})`;
      }
      case AstKind.Binary:
        return this.generateBinary(node as BinaryExpr);
      case AstKind.Call:
        return this.generateCall(node as CallExpr);
      case AstKind.Cast: {
        const cast = node as CastExpr;
        return `((${csharpSourceType(cast.toType)}) ${
          this.generateExpression(cast.expr as ExprNode)
        })`;
      }
      case AstKind.Deref:
        return `Load(${this.machineInt((node as MemExpr).expr)})`;
      case AstKind.Conditional: {
        const conditional = node as ConditionalExpr;
        return `(${this.condition(conditional.condition)} ? ${
          this.generateExpression(conditional.whenTrue)
        } : ${this.generateExpression(conditional.whenFalse)})`;
      }
      default:
        return "default";
    }
  }

  private generateCall(call: CallExpr): string {
    if (call.callee) {
      const args = call.args.map((arg) => this.generateExpression(arg)).join(
        ", ",
      );
      return `${
        renderCallCallee(
          call.callee,
          (callee) => this.generateExpression(callee),
        )
      }(${args})`;
    }
    if (call.func.startsWith("__token:")) {
      return `default(System.${csharpIdentifier(call.func.slice(8))})`;
    }
    if (call.func.startsWith("__isinst:")) {
      const type = csharpSourceType(call.func.slice(9));
      return `(${this.generateExpression(call.args[0])} is ${type})`;
    }
    if (call.allocationType) {
      const type = csharpSourceType(call.allocationType);
      const args = call.args.map((arg) => this.generateExpression(arg));
      if (type.endsWith("[]")) {
        const length = args[0] ?? this.generateExpression(
          CallExpr.unknownValue(call.addrRange, "missing array length"),
        );
        const element = type.replace(/\[,*\]$/, "");
        return `new ${element}[${length}]`;
      }
      return `new ${type}(${args.join(", ")})`;
    }
    if (isRegisterCallTarget(call.func)) {
      const args = call.args.map((arg) => this.generateExpression(arg)).join(
        ", ",
      );
      return `Invoke(${this.symbolReference(call.func)}${
        args ? `, ${args}` : ""
      })`;
    }
    const method = parseCSharpMethodSignature(call.func);
    if (method) return this.generateManagedCall(call, method);
    // An IL2CPP method without r2unity metadata still names its managed
    // owner and member; its trailing null is the hidden MethodInfo*.
    const il2cpp = this.humanizeSymbols
      ? il2cppMethodDisplayName(call.func)
      : undefined;
    const rawArgs = [...call.args];
    const hidden = rawArgs.at(-1);
    if (il2cpp && hidden instanceof ConstExpr && hidden.value === 0) {
      rawArgs.pop();
    }
    const args = rawArgs.map((arg) => this.generateExpression(arg)).join(
      ", ",
    );
    return `${il2cpp ?? this.callableName(call.func)}(${args})`;
  }

  private generateManagedCall(
    call: CallExpr,
    method: CSharpMethodSignature,
  ): string {
    this.callOwners.add(method.owner);
    const { receiver, args: rawArgs, exact } = managedArguments(
      call,
      method,
      this.il2cpp,
    );
    const args = rawArgs.map((arg, index) => {
      const parameter = method.parameters[index];
      const value = parameter
        ? this.assignmentValue(parameter.type, arg)
        : this.generateExpression(arg);
      return parameter?.byRef ? `ref ${value}` : value;
    });
    const target = receiver ? this.generateExpression(receiver) : method.owner;

    if (!exact) {
      return `${target}.${csharpMemberName(method.name)}(${args.join(", ")})`;
    }
    if (method.isConstructor) {
      if (target === "this") {
        return method.owner === this.currentOwner
          ? `this(${args.join(", ")})`
          : `base(${args.join(", ")})`;
      }
      return `new ${method.owner}(${args.join(", ")})`;
    }

    const operator = csharpOperator(method.name);
    if (operator && args.length === 2) {
      return `(${args[0]} ${operator} ${args[1]})`;
    }
    if (method.name === "op_Implicit" || method.name === "op_Explicit") {
      return args.length === 1
        ? `((${method.returnType}) ${args[0]})`
        : `default(${method.returnType})`;
    }

    if (method.name.startsWith("get_") && args.length === 0) {
      return `${target}.${csharpIdentifier(method.name.slice(4))}`;
    }
    if (method.name.startsWith("set_") && args.length === 1) {
      return `${target}.${csharpIdentifier(method.name.slice(4))} = ${args[0]}`;
    }
    if (method.name === "get_Item") {
      return `${target}[${args.join(", ")}]`;
    }
    if (method.name === "set_Item" && args.length >= 2) {
      return `${target}[${args.slice(0, -1).join(", ")}] = ${args.at(-1)}`;
    }
    return `${target}.${csharpMemberName(method.name)}(${args.join(", ")})`;
  }

  private constructorInitializer(body: BlockNode): string {
    const statement = body.statements.find((candidate) =>
      candidate.kind !== AstKind.VariableDecl
    );
    if (statement?.kind !== AstKind.ExprStmt) return "";
    const expression = (statement as ExprStmtNode).expr;
    if (expression?.kind !== AstKind.Call) return "";
    const call = expression as CallExpr;
    const method = parseCSharpMethodSignature(call.func);
    if (!method?.isConstructor || call.args.length === 0) return "";
    const layout = managedArguments(call, method, this.il2cpp);
    if (
      !layout.exact || !(layout.receiver instanceof VarRefExpr) ||
      this.aliases.get(layout.receiver.name) !== "this"
    ) return "";
    const args = layout.args.map((arg) => this.generateExpression(arg));
    this.constructorCall = statement;
    const target = method.owner === this.currentOwner ? "this" : "base";
    return ` : ${target}(${args.join(", ")})`;
  }

  private generateLoop(loop: LoopNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    switch (loop.loopType) {
      case LoopType.DoWhile:
        return `${pad}do {\n${
          this.generateBlock(loop.body, indentLevel + 1)
        }${pad}} while (${this.condition(loop.condition as ExprNode)});`;
      case LoopType.While:
        return `${pad}while (${
          this.condition(loop.condition as ExprNode)
        }) {\n${this.generateBlock(loop.body, indentLevel + 1)}${pad}}`;
      case LoopType.For: {
        const init = loop.init ? this.inlineStatement(loop.init) : "";
        const condition = loop.condition
          ? this.condition(loop.condition as ExprNode)
          : "true";
        const iteration = loop.iter ? this.inlineStatement(loop.iter) : "";
        return `${pad}for (${init}; ${condition}; ${iteration}) {\n${
          this.generateBlock(loop.body, indentLevel + 1)
        }${pad}}`;
      }
      case LoopType.ForIn:
        return `${pad}foreach (var ${
          this.generateExpression(loop.iterationVariable as ExprNode)
        } in ${this.generateExpression(loop.iterable as ExprNode)}) {\n${
          this.generateBlock(loop.body, indentLevel + 1)
        }${pad}}`;
    }
  }

  private generateSwitch(node: SwitchNode, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    let output = `${pad}switch (${
      this.generateExpression(node.expr as ExprNode)
    }) {\n`;
    for (const branch of node.cases) {
      output += this.generateCase(branch, indentLevel + 1) + "\n";
    }
    return output + `${pad}}`;
  }

  private generateCase(branch: SwitchCase, indentLevel: number): string {
    const pad = this.pad(indentLevel);
    const label = branch.label === "default"
      ? "default"
      : `case ${branch.label}`;
    let output = `${pad}${label}:`;
    if (branch.body.statements.length > 0) {
      output += `\n${
        this.generateBlock(branch.body, indentLevel + 1).replace(/\n$/, "")
      }`;
    }
    return output;
  }

  private generateBinary(binary: BinaryExpr): string {
    const booleanComparison = this.booleanZeroComparison(binary);
    if (booleanComparison) return booleanComparison;
    // Only comparisons see Dart values; arithmetic operands are offsets,
    // shift counts and untagged math (see DartSmi).
    const op = String(binary.op);
    const isValueOp = ["==", "!=", "<", "<=", ">", ">=", "&&", "||"]
      .includes(op);
    const bitwise = op === "&" || op === "|" || op === "^";
    const render = (e: ExprNode) =>
      isValueOp ? this.generateExpression(e) : this.machineInt(e, bitwise);
    const left = render(binary.left as ExprNode);
    const right = render(binary.right as ExprNode);
    switch (binary.op) {
      case BinaryOperator.SDiv:
        return `(${left} / ${right})`;
      case BinaryOperator.SMod:
        return `(${left} % ${right})`;
      case BinaryOperator.Shr:
        return `((ulong) ${left} >> (int) ${right})`;
      case BinaryOperator.Sar:
        return `(${left} >> ${right})`;
      case BinaryOperator.RotL:
        return `System.Numerics.BitOperations.RotateLeft((ulong) ${left}, (int) ${right})`;
      case BinaryOperator.RotR:
        return `System.Numerics.BitOperations.RotateRight((ulong) ${left}, (int) ${right})`;
      case BinaryOperator.SignExt:
        return `((${
          this.signExtensionType(binary.right as ExprNode)
        }) ${left})`;
      default:
        return `(${left} ${binary.op} ${right})`;
    }
  }

  private generateConst(constant: ConstExpr): string {
    if (constant.literalKind === "null") return "null";
    if (typeof constant.value === "string") {
      return JSON.stringify(constant.value).replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
    }
    const type = csharpSourceType(constant.typeInfo);
    const bit = type === "bool" ? booleanValue(constant) : undefined;
    if (bit !== undefined) return String(bit);
    const limit = !this.dartSnapshot &&
      namedIntegerLimit(constant, type, "csharp");
    if (limit) return limit;
    if (
      type === "long" &&
      (typeof constant.value === "bigint" ||
        Number.isSafeInteger(constant.value))
    ) {
      return `${constant.value}L`;
    }
    if (Number.isNaN(constant.value)) return "double.NaN";
    if (constant.value === Infinity) return "double.PositiveInfinity";
    if (constant.value === -Infinity) return "double.NegativeInfinity";
    if (this.dartSnapshot && Number.isSafeInteger(constant.value)) {
      const value = constant.value as number;
      if (
        (this.bitwiseDepth > 0 || this.dartHex.has(constant)) && value >= 10
      ) {
        return `0x${value.toString(16)}${value > 0x7fffffff ? "L" : ""}`;
      }
      const smi = this.machineIntDepth === 0 && value !== 0 &&
          !this.dartRaw.has(constant) && Math.abs(value) <= 0x40000000
        ? decodeSmi(value)
        : undefined;
      if (smi !== undefined) {
        return `${smi} /* smi 0x${(value >>> 0).toString(16)} */`;
      }
    }
    if (
      Number.isInteger(constant.value) &&
      (constant.value > 0x7fffffff || constant.value < -0x80000000)
    ) return `${constant.value}L`;
    return String(constant.value);
  }

  private condition(expression: ExprNode): string {
    const text = this.generateExpression(expression);
    return this.isBooleanExpression(expression) ? text : `(${text}) != 0`;
  }

  private isBooleanExpression(expression: ExprNode): boolean {
    return isBooleanShaped(expression) ||
      (expression.kind === AstKind.VarRef &&
        this.expressionType(expression) === "bool") ||
      csharpSourceType(expression.typeInfo) === "bool";
  }

  private generateVariableAssignment(
    rawName: string,
    value: string,
    type: string | undefined,
    indentLevel: number,
  ): string {
    const pad = this.pad(indentLevel);
    const alias = this.aliases.get(rawName);
    const name = alias ?? csharpIdentifier(rawName);
    if (!alias && !this.declared.has(name) && this.canDeclare(rawName)) {
      this.declareVariable(rawName, type || "object");
      return `${pad}var ${name} = ${value};`;
    }
    return `${pad}${name} = ${value};`;
  }

  private declareVariable(rawName: string, type: string): string {
    const name = this.aliases.get(rawName) ?? csharpIdentifier(rawName);
    this.alias(rawName, name, type);
    this.declared.add(name);
    return name;
  }

  private alias(
    raw: string | undefined,
    source: string,
    type: string,
  ): void {
    if (!raw) return;
    this.aliases.set(raw, source);
    this.variableTypes.set(raw, type);
  }

  private collectByRefLocalTypes(root: AstNode): void {
    walkAst(root, (node) => {
      if (!(node instanceof CallExpr)) return;
      const call = node;
      const method = parseCSharpMethodSignature(call.func);
      if (method) {
        const offset = managedReceiverSlots(method, call.callKind);
        method.parameters.forEach((parameter, index) => {
          if (!parameter.byRef) return;
          const argument = call.args[index + offset];
          if (!(argument instanceof VarRefExpr)) return;
          if (/^(?:l|stack)\d+$/.test(argument.name)) {
            this.variableTypes.set(argument.name, parameter.type);
          }
        });
      }
    });
  }

  private expressionType(expression: ExprNode | undefined): string | undefined {
    if (!expression) return undefined;
    if (expression.kind === AstKind.VarRef) {
      const name = (expression as VarRefExpr).name;
      return this.variableTypes.get(name) ??
        this.variableTypes.get(this.aliases.get(name) || "");
    }
    if (
      expression.kind === AstKind.Call &&
      (expression as CallExpr).allocationType
    ) {
      return csharpSourceType((expression as CallExpr).allocationType);
    }
    if (expression.kind === AstKind.Cast) {
      return csharpSourceType((expression as CastExpr).toType);
    }
    if (expression.kind === AstKind.Const) {
      const value = expression as ConstExpr;
      if (value.literalKind === "null") return "object";
      if (typeof value.value === "string") return "string";
      if (value.typeInfo) return csharpSourceType(value.typeInfo);
      if (!Number.isInteger(value.value)) return "double";
      // A native register constant is as wide as its register: a page
      // address (`adrp`) is a pointer, not an int.
      if (value.address) return "nint";
      return value.integer?.bits === 64 ? "long" : "int";
    }
    return expression.typeInfo && csharpSourceType(expression.typeInfo);
  }

  private assignmentValue(type: string, expression: ExprNode): string {
    const bit = type === "bool"
      ? renderBoolean(expression, (v) => this.condition(v))
      : undefined;
    if (bit !== undefined) return bit;
    if (
      expression.kind === AstKind.Const &&
      Number((expression as ConstExpr).value) === 0 &&
      !isCSharpNumericType(type) && type !== "object" && type !== "dynamic"
    ) return `default(${type})`;
    if (
      expression.kind === AstKind.Const &&
      typeof (expression as ConstExpr).value === "number" &&
      !isCSharpNumericType(type) &&
      !["bool", "string", "object", "dynamic"].includes(type)
    ) return `((${type}) ${this.generateExpression(expression)})`;
    return this.generateExpression(expression);
  }

  private booleanZeroComparison(binary: BinaryExpr): string | undefined {
    if (binary.op !== BinaryOperator.Eq && binary.op !== BinaryOperator.Ne) {
      return undefined;
    }
    const left = binary.left as ExprNode;
    const right = binary.right as ExprNode;
    const boolean = this.isZero(left) && this.isBooleanExpression(right)
      ? right
      : this.isZero(right) && this.isBooleanExpression(left)
      ? left
      : undefined;
    if (!boolean) return undefined;
    const value = this.generateExpression(boolean);
    return binary.op === BinaryOperator.Eq ? `(!${value})` : value;
  }

  private isZero(expression: ExprNode): boolean {
    return expression.kind === AstKind.Const &&
      Number((expression as ConstExpr).value) === 0;
  }

  private methodModifiers(
    rawName: string,
    isStatic: boolean,
    isConstructor: boolean,
    isStaticConstructor: boolean,
  ): string {
    if (isStaticConstructor) return "static ";
    const modifiers: string[] = [];
    for (const access of ["public", "protected", "internal", "private"]) {
      if (this.hasFlag(rawName, access)) {
        modifiers.push(access);
        break;
      }
    }
    if (isStatic && !isConstructor) modifiers.push("static");
    if (this.hasFlag(rawName, "virtual") && !isConstructor) {
      modifiers.push("virtual");
    }
    if (this.hasFlag(rawName, "abstract") && !isConstructor) {
      modifiers.push("abstract");
    }
    return modifiers.length ? modifiers.join(" ") + " " : "";
  }

  private callableName(raw: string): string {
    let name = raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
    if (this.humanizeSymbols) name = name.replace(/^method\.(?:\w+\.)+/, "");
    return csharpQualifiedName(name);
  }

  private symbolReference(raw: string): string {
    const alias = this.aliases.get(raw);
    if (alias) return alias;
    // radare2 flag spaces (`obj.__MergedGlobals`) are not source scopes; a
    // dotted spelling would read as member access on an undefined `obj`.
    const flag = raw.match(/^(?:obj|reloc|global|loc)\.(.+)$/);
    if (flag) return csharpIdentifier(flag[1]);
    return csharpQualifiedName(raw.replace(/^(?:sym\.)?(?:imp\.)?/, ""));
  }

  private inlineStatement(node: AstNode): string {
    const statements = node.kind === AstKind.Block
      ? (node as BlockNode).statements
      : [node];
    return statements.map((statement) =>
      this.generateStatement(statement, 0).trim().replace(/;$/, "")
    ).filter((text) => text && !text.startsWith("//")).join(", ");
  }

  private signExtensionType(width: ExprNode): string {
    if (width.kind !== AstKind.Const) return "long";
    const bits = Number((width as ConstExpr).value);
    if (bits <= 8) return "sbyte";
    if (bits <= 16) return "short";
    if (bits <= 32) return "int";
    return "long";
  }

  private canDeclare(name: string): boolean {
    return /^(?:l|v|stack|r)\d+$/i.test(name);
  }

  private hasFlag(name: string, flag: string): boolean {
    return new RegExp(`(?:^|\\.)${flag}(?:\\.|$)`).test(name);
  }

  private ownerFromFlag(raw: string): string {
    const parts = raw.replace(/^method\.(?:\w+\.)+/, "").split(".");
    return parts.length > 1 ? parts.at(-2)! : "Decompiled";
  }

  private methodFromFlag(raw: string): string {
    return raw.replace(/^method\.(?:\w+\.)+/, "").split(".").pop() || raw;
  }

  private singleLineComment(text: string): string {
    return text.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  }

  private pad(level: number): string {
    return " ".repeat(level * this.indentSize);
  }
}

function csharpMemberName(raw: string): string {
  const generic = raw.match(/^([^<]+)<(.+)>$/);
  if (!generic) return csharpIdentifier(raw);
  const args = generic[2].split(",").map(csharpSourceType).join(", ");
  return `${csharpIdentifier(generic[1])}<${args}>`;
}

function csharpOperator(raw: string): string | undefined {
  return ({
    op_Equality: "==",
    op_Inequality: "!=",
    op_LessThan: "<",
    op_LessThanOrEqual: "<=",
    op_GreaterThan: ">",
    op_GreaterThanOrEqual: ">=",
    op_Addition: "+",
    op_Subtraction: "-",
    op_Multiply: "*",
    op_Division: "/",
    op_Modulus: "%",
    op_BitwiseAnd: "&",
    op_BitwiseOr: "|",
    op_ExclusiveOr: "^",
    op_LeftShift: "<<",
    op_RightShift: ">>",
  } as Record<string, string>)[raw];
}

function isCSharpNumericType(type: string): boolean {
  return new Set([
    "sbyte",
    "byte",
    "char",
    "short",
    "ushort",
    "int",
    "uint",
    "long",
    "ulong",
    "nint",
    "nuint",
    "float",
    "double",
    "decimal",
  ]).has(type);
}
