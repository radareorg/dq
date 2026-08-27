// C++ backend backed by demangled symbols, RTTI class facts, and vtable slots.

import {
  AstKind,
  AstNode,
  BlockNode,
  CallExpr,
  ExprNode,
  FunctionNode,
  MemberAccessExpr,
  ReturnNode,
  ThrowNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { FunctionType } from "../ir/IRTypes.ts";
import type { CPlusPlusFunctionResolver } from "../semantics/CPlusPlus.ts";
import {
  CPlusPlusFunctionFact,
  cPlusPlusIdentifier,
  cPlusPlusQualifiedName,
} from "../semantics/CPlusPlusTypes.ts";
import { CCodeGenerator } from "./CCodeGenerator.ts";

export class CPlusPlusCodeGenerator extends CCodeGenerator {
  private aliases = new Map<string, string>();
  private variableTypes = new Map<string, string>();
  private currentFunction?: CPlusPlusFunctionFact;

  constructor(
    humanizeSymbols = true,
    private resolver?: CPlusPlusFunctionResolver,
  ) {
    super(humanizeSymbols);
  }

  override generateFunction(fn: FunctionNode): string {
    const sig = fn.signature as FunctionType;
    this.currentFunction = this.resolve(fn.addrRange?.[0], fn.name);
    this.aliases.clear();
    this.variableTypes.clear();

    const machineParameters = [...(sig.parameters || [])];
    const sourceParameters = [...machineParameters];
    const instance = !!this.currentFunction?.owner &&
      (sourceParameters[0]?.name === "this" ||
        sourceParameters.length > this.currentFunction.parameterTypes.length);
    if (instance) {
      const receiver = sourceParameters.shift();
      if (receiver) {
        this.aliases.set(receiver.name, "this");
        const storage = (receiver as any).storage;
        if (typeof storage === "string") this.aliases.set(storage, "this");
      }
      this.aliases.set("self", "this");
      if (this.currentFunction?.owner) {
        this.variableTypes.set("this", `${this.currentFunction.owner} *`);
      }
    }

    const params = sourceParameters.map((parameter, index) => {
      const name = cPlusPlusIdentifier(parameter.name || `arg${index + 1}`);
      const type = this.currentFunction?.parameterTypes[index] ||
        this.sourceType(parameter.type?.name);
      this.aliases.set(parameter.name, name);
      const storage = (parameter as any).storage;
      if (typeof storage === "string") this.aliases.set(storage, name);
      this.variableTypes.set(name, type);
      return this.parameterDeclaration(type, name);
    });

    const method = this.currentFunction;
    const name = method
      ? cPlusPlusQualifiedName(method.qualifiedName)
      : this.cIdentifier(fn.name);
    const declaredReturn = this.sourceType(sig.returnType?.name);
    const returnType = method?.isConstructor || method?.isDestructor
      ? ""
      : declaredReturn === "void" && this.hasValueReturn(fn.body)
      ? "auto "
      : `${declaredReturn} `;
    const qualifiers = method?.isConst ? " const" : "";
    let output = "";
    if (fn.annotation) output += `// ${this.singleLine(fn.annotation)}\n`;
    output += `${returnType}${name}(${params.join(", ")})${qualifiers} {\n`;
    output += this.generateBlock(fn.body, 1);
    output += "}\n";
    return output;
  }

  override generateStatement(node: AstNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * 4);
    if (
      node.kind === AstKind.Return &&
      (this.currentFunction?.isConstructor ||
        this.currentFunction?.isDestructor)
    ) {
      return `${pad}return;`;
    }
    if (node.kind === AstKind.VariableDecl) {
      const declaration = node as VariableDeclNode;
      this.variableTypes.set(
        this.aliases.get(declaration.name) || declaration.name,
        this.sourceType(declaration.typeDesc?.name),
      );
    }
    if (node.kind === AstKind.Throw) {
      const thrown = node as ThrowNode;
      if (
        thrown.expr.kind === AstKind.VarRef &&
        (thrown.expr as VarRefExpr).name === "__current_exception"
      ) return `${pad}throw;`;
      if (
        thrown.expr.kind === AstKind.VarRef &&
        (thrown.expr as VarRefExpr).name === "__unresolved_exception"
      ) return `${pad}throw 0; // unresolved exception object`;
      return `${pad}throw ${
        this.generateExpression(thrown.expr as ExprNode, indentLevel)
      };`;
    }
    if (node.kind === AstKind.Try) {
      return this.generateTry(node as TryNode, indentLevel);
    }
    return super.generateStatement(node, indentLevel);
  }

  override generateExpression(node: AstNode, indentLevel = 0): string {
    if (node.kind === AstKind.VarRef) {
      const name = (node as VarRefExpr).name;
      return this.aliases.get(name) || cPlusPlusIdentifier(name);
    }
    if (node.kind === AstKind.MemberAccess) {
      const member = node as MemberAccessExpr;
      const object = this.generateExpression(member.object, indentLevel);
      const op = object === "this" || this.isPointerExpression(member.object)
        ? "->"
        : ".";
      return `${object}${op}${cPlusPlusIdentifier(member.member)}`;
    }
    return super.generateExpression(node, indentLevel);
  }

  protected override generateCallExpression(
    call: CallExpr,
    indentLevel: number,
  ): string {
    if (call.cPlusPlusVirtualCall && call.receiver) {
      const { receiver, op } = this.renderMemberReceiver(
        call.receiver,
        call.cPlusPlusVirtualCall.owner,
        indentLevel,
      );
      const args = call.args.slice(1).map((argument) =>
        this.generateExpression(argument, indentLevel)
      ).join(", ");
      return `${receiver}${op}${
        cPlusPlusIdentifier(call.cPlusPlusVirtualCall.method)
      }(${args})`;
    }

    const method = this.resolve(call.targetAddr, call.func);
    if (method) {
      const instance = !!method.owner && !method.isStatic &&
        call.args.length > method.parameterTypes.length;
      const receiver = instance ? call.args[0] : undefined;
      const args = call.args.slice(instance ? 1 : 0).map((argument) =>
        this.generateExpression(argument, indentLevel)
      ).join(", ");
      if (method.isConstructor) {
        return `${
          cPlusPlusQualifiedName(method.owner || method.name)
        }(${args})`;
      }
      if (method.isDestructor && receiver) {
        const rendered = this.renderMemberReceiver(
          receiver,
          method.owner,
          indentLevel,
        );
        return `${rendered.receiver}${rendered.op}${
          cPlusPlusIdentifier(method.name)
        }()`;
      }
      if (receiver) {
        const rendered = this.renderMemberReceiver(
          receiver,
          method.owner,
          indentLevel,
        );
        return `${rendered.receiver}${rendered.op}${
          cPlusPlusIdentifier(method.name)
        }(${args})`;
      }
      return `${cPlusPlusQualifiedName(method.qualifiedName)}(${args})`;
    }
    return super.generateCallExpression(call, indentLevel);
  }

  private generateTry(node: TryNode, indentLevel: number): string {
    const pad = " ".repeat(indentLevel * 4);
    let output = `${pad}try {\n${
      this.generateBlock(node.tryBlock, indentLevel + 1)
    }${pad}}`;
    const clauses = this.normalizedCatchClauses(node);
    if (node.catchBlock && clauses.length > 0) {
      const variable = cPlusPlusIdentifier(node.catchVariable || "error");
      for (const clause of clauses) {
        const header = clause.catchAll || clause.kind === "cleanup"
          ? "..."
          : `const ${clause.type} &${variable}`;
        output += ` catch (${header}) {\n${
          this.generateBlock(node.catchBlock, indentLevel + 1)
        }`;
        if (
          clause.kind === "cleanup" &&
          !this.blockEndsInThrow(node.catchBlock)
        ) output += `${" ".repeat((indentLevel + 1) * 4)}throw;\n`;
        output += `${pad}}`;
      }
    }
    if (node.finallyBlock) {
      output += `\n${pad}// finally / cleanup\n${
        this.generateBlock(node.finallyBlock, indentLevel)
      }`;
    }
    return output;
  }

  private normalizedCatchClauses(node: TryNode): TryNode["catchClauses"] {
    const source = node.catchClauses.length > 0
      ? node.catchClauses
      : [{ catchAll: true, kind: "catch" as const }];
    const seen = new Set<string>();
    return source
      .filter((clause) => clause.kind !== "filter")
      .filter((clause) => {
        const key = `${clause.kind}:${clause.type}:${clause.catchAll}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((left, right) =>
        Number(!!left.catchAll) - Number(!!right.catchAll)
      );
  }

  private blockEndsInThrow(block: BlockNode): boolean {
    return block.statements.at(-1)?.kind === AstKind.Throw;
  }

  private hasValueReturn(node: AstNode): boolean {
    if (node.kind === AstKind.Return) return !!(node as ReturnNode).expr;
    if (node.kind === AstKind.Block) {
      return (node as BlockNode).statements.some((item) =>
        this.hasValueReturn(item)
      );
    }
    const children = (node as any).thenBlock
      ? [(node as any).thenBlock, (node as any).elseBlock]
      : node.kind === AstKind.Loop
      ? [(node as any).body]
      : node.kind === AstKind.Switch
      ? (node as any).cases.map((item: any) => item.body)
      : node.kind === AstKind.Try
      ? [
        (node as TryNode).tryBlock,
        (node as TryNode).catchBlock,
        (node as TryNode).finallyBlock,
      ]
      : [];
    return children.filter(Boolean).some((item: AstNode) =>
      this.hasValueReturn(item)
    );
  }

  private isPointerExpression(node: ExprNode): boolean {
    if (node.kind === AstKind.VarRef) {
      const raw = (node as VarRefExpr).name;
      const name = this.aliases.get(raw) || raw;
      return name === "this" || /\*/.test(this.variableTypes.get(name) || "");
    }
    return false;
  }

  private renderMemberReceiver(
    node: ExprNode,
    owner: string | undefined,
    indentLevel: number,
  ): { receiver: string; op: "." | "->" } {
    const receiver = this.generateExpression(node, indentLevel);
    if (receiver === "this" || this.isPointerExpression(node)) {
      return { receiver, op: "->" };
    }
    if (node.kind === AstKind.VarRef) {
      const raw = (node as VarRefExpr).name;
      const name = this.aliases.get(raw) || raw;
      if (/&/.test(this.variableTypes.get(name) || "")) {
        return { receiver, op: "." };
      }
    }
    if (owner) {
      return {
        receiver: `reinterpret_cast<${
          cPlusPlusQualifiedName(owner)
        } *>(${receiver})`,
        op: "->",
      };
    }
    return { receiver, op: "." };
  }

  private resolve(
    addr: number | undefined,
    name: string,
  ): CPlusPlusFunctionFact | undefined {
    return this.resolver?.(addr, name);
  }

  private sourceType(type: string | undefined): string {
    const value = String(type || "void").replace(/^type\./, "");
    return value === "unknown" ? "std::uintptr_t" : value;
  }

  private parameterDeclaration(type: string, name: string): string {
    if (/\(\s*\*\s*\)/.test(type)) {
      return type.replace(/\(\s*\*\s*\)/, `(*${name})`);
    }
    const array = type.match(/^(.*?)(\s*\[[^\]]*\])$/);
    if (array) return `${array[1].trim()} ${name}${array[2]}`;
    return `${type} ${name}`;
  }

  private singleLine(text: string): string {
    return text.replace(/[\r\n]+/g, " ").replace(/\*\//g, "* /");
  }
}
