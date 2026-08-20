// src/analysis/TypePropagator.ts
// -----------------------------------------------------------------------------
// Performs type inference/propagation on the high-level AST.
// Fills in typeInfo for expressions, statements, and variables based on usage.
// -----------------------------------------------------------------------------

import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  ArrayType,
  EnumType,
  FunctionType,
  isCommutative,
  PointerType,
  PrimitiveType,
  ReferenceType,
  StructType,
  TypeDescriptor,
  TypeKind,
} from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { Logger } from "../utils/Logger.ts";

export interface TypePropagatorOptions {
  getFunctionType?: (name: string) => any;
}

// Operators whose result is a boolean: equality/relational comparisons and
// the logical connectives. `&`/`|` are bitwise and stay integer-typed.
const BOOLEAN_OPERATORS = new Set([
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "&&",
  "||",
]);

export class TypePropagator {
  private log = new Logger("TypePropagator");
  // variable types may be TypeDescriptor or TypeInfo; use any
  private varTypes = new Map<string, any>();
  // Names whose type is authoritative (r2 facts: signature params, afvj
  // declarations). Assignments never overwrite these.
  private declaredVars = new Set<string>();
  private fnType?: FunctionType;

  constructor(private options: TypePropagatorOptions = {}) {}

  propagate(fn: FunctionNode): void {
    this.log.info(`Propagating types for function ${fn.name}`);
    // Initialize variable types from signature
    this.fnType = fn.signature;
    for (const param of fn.signature.parameters) {
      this.varTypes.set(param.name, param.type);
      this.declaredVars.add(param.name);
    }
    // Initialize from local declarations. A weak (register-width / fallback)
    // type is a display default, not a recovered fact, so it is seeded but
    // NOT marked authoritative — inference may refine it.
    this.collectVarDecls(fn.body).forEach((v) => {
      this.varTypes.set(v.name, v.typeDesc);
      if (!(v as any).weakType) this.declaredVars.add(v.name);
    });

    // Traverse AST and infer types
    this.inferBlock(fn.body);

    // Set return type from Return nodes if possible
    this.inferReturnType(fn);
  }

  private inferBlock(block: BlockNode): void {
    for (const stmt of block.statements) {
      this.inferStmt(stmt);
    }
  }

  private inferStmt(node: any): void {
    if (node instanceof ExprStmtNode) {
      this.inferExpr(node.expr);
    } else if (node instanceof AssignmentNode) {
      const dst = this.inferExpr(node.target);
      const src = this.inferExpr(node.value);
      // propagate type: dst variable gets src type if variable, but a
      // declared (r2-fact) type is authoritative and never overwritten.
      if (
        node.target instanceof VarRefExpr &&
        !this.declaredVars.has(node.target.name)
      ) {
        this.varTypes.set(node.target.name, src);
      }
      node.typeInfo = src;
    } else if (node instanceof ReturnNode) {
      if (node.expr) {
        const t = this.inferExpr(node.expr);
        node.typeInfo = t;
      }
    } else if (node instanceof IfNode) {
      this.inferExpr(node.condition);
      this.inferBlock(node.thenBlock);
      if (node.elseBlock) this.inferBlock(node.elseBlock);
    } else if (node instanceof LoopNode) {
      if (node.init) this.inferStmt(node.init);
      if (node.condition) this.inferExpr(node.condition);
      if (node.iter) this.inferStmt(node.iter);
      this.inferBlock(node.body);
    } else if (node instanceof SwitchNode) {
      this.inferExpr(node.expr);
      node.cases.forEach((c) => this.inferStmt(c));
    } else if (node instanceof SwitchCase) {
      this.inferBlock(node.body);
    } else if (node instanceof VariableDeclNode) {
      if (node.initializer) {
        const initType = this.inferExpr(node.initializer);
        node.initializer.typeInfo = initType;
        // Refine a weak (register-width) declaration from its initializer: a
        // local initialized with a comparison is a Bool, and one initialized
        // with a decoded string literal is a String, not an int64_t.
        if (
          (node as any).weakType &&
          (this.isBooleanType(initType) || initType?.name === "String")
        ) {
          node.typeDesc = initType;
          this.varTypes.set(node.name, initType);
          this.declaredVars.add(node.name);
          return;
        }
      }
      this.varTypes.set(node.name, node.typeDesc);
    }
  }

  // Infer expression type; may return TypeDescriptor or TypeInfo
  private inferExpr(expr: any): any {
    if (expr instanceof ConstExpr) {
      // A decoded small-string constant renders as a string literal, so it is
      // a Swift String. Swift-only: in C a string constant is a char*, which
      // the codegen already handles, so leaving the width type there is fine.
      const swift =
        (GlobalConfig.getString("reflow.lang") || "C").toLowerCase() === "swift";
      if (
        swift &&
        (typeof (expr as any).asciiComment === "string" ||
          typeof expr.value === "string")
      ) {
        return expr.typeInfo = new TypeInfo("String", 128) as any;
      }
      const t = expr.typeInfo ?? this.inferConstType(expr.value);
      expr.typeInfo = t;
      return t;
    }
    if (expr instanceof VarRefExpr) {
      // Known fact (declaration/param/assignment) wins, then any type the
      // structurer already attached; int32 is only a display default and is
      // never recorded in the variable-type map.
      const t = this.varTypes.get(expr.name) ?? expr.typeInfo ??
        TypeInfo.integer(32);
      expr.typeInfo = t;
      return t;
    }
    if (expr instanceof MemberAccessExpr) {
      const objT = this.inferExpr(expr.object);
      if (objT?.kind === TypeKind.Struct) {
        const st = objT as StructType;
        const field = st.fields.find((f) => f.name === expr.member);
        if (field) {
          expr.typeInfo = field.type;
          return field.type;
        }
      }
      // fallback pointer to underlying
      if (objT?.kind === TypeKind.Pointer) {
        const pt = objT as PointerType;
        if (pt.to.kind === TypeKind.Struct) {
          const st = pt.to as StructType;
          const fld = st.fields.find((f) => f.name === expr.member);
          if (fld) {
            expr.typeInfo = fld.type;
            return fld.type;
          }
        }
      }
      return expr.typeInfo = objT;
    }
    if (expr instanceof ArrayAccessExpr) {
      const arrT = this.inferExpr(expr.array);
      const idxT = this.inferExpr(expr.index);
      if (arrT?.kind === TypeKind.Array) {
        const at = arrT as ArrayType;
        expr.typeInfo = at.elementType;
        return at.elementType;
      }
      if (arrT?.kind === TypeKind.Pointer) {
        const pt = arrT as PointerType;
        expr.typeInfo = pt.to;
        return pt.to;
      }
      if (this.isTypeInfoPointer(arrT)) {
        expr.typeInfo = arrT.underlyingType || TypeInfo.integer(8);
        return expr.typeInfo;
      }
      return expr.typeInfo = arrT;
    }
    if (expr instanceof UnaryExpr) {
      const ot = this.inferExpr(expr.operand);
      // Logical negation yields a boolean regardless of its operand's type.
      if (String(expr.op) === "!") {
        return expr.typeInfo = TypeInfo.boolean() as any;
      }
      expr.typeInfo = ot;
      return ot;
    }
    if (expr instanceof BinaryExpr) {
      const lt = this.inferExpr(expr.left);
      const rt = this.inferExpr(expr.right);
      // Comparisons and logical connectives are boolean-valued.
      if (BOOLEAN_OPERATORS.has(String(expr.op))) {
        return expr.typeInfo = TypeInfo.boolean() as any;
      }
      let res: any;
      if (this.isPointerType(lt) && this.isPrimitiveLike(rt)) {
        res = lt;
      } else if (this.isPointerType(rt) && this.isPrimitiveLike(lt)) {
        res = rt;
      } else if (lt?.kind && lt.kind === rt?.kind) {
        res = lt;
      } else if (lt?.name && lt.name === rt?.name) {
        res = lt;
      } else {
        // promote to primitive of max size
        const lsz = this.typeSize(lt);
        const rsz = this.typeSize(rt);
        // Cast to satisfy TypeDescriptor type
        res = TypeInfo.integer(Math.max(lsz, rsz)) as any;
      }
      expr.typeInfo = res;
      return res;
    }
    if (expr instanceof CallExpr) {
      for (const arg of expr.args) this.inferExpr(arg);
      const known = expr.typeInfo || this.lookupCallReturnType(expr.func);
      if (known) {
        expr.typeInfo = known;
        return known;
      }
      const fallback = TypeInfo.integer(32);
      expr.typeInfo = fallback;
      return fallback;
    }
    if (expr instanceof CastExpr) {
      expr.typeInfo = expr.toType;
      this.inferExpr(expr.expr);
      return expr.toType;
    }
    // default
    return expr.typeInfo ?? TypeInfo.integer(32);
  }

  private lookupCallReturnType(name: string): any {
    const ftype = this.options.getFunctionType?.(name);
    if (!ftype || typeof ftype !== "object") return undefined;
    return typeInfoFromCType(ftype.ret ?? ftype.returnType);
  }

  private isBooleanType(t: any): boolean {
    return t?.name === "bool" || t?.name === "Bool" || t?.name === "int1_t";
  }

  private isPointerType(t: any): boolean {
    return t?.kind === TypeKind.Pointer || this.isTypeInfoPointer(t);
  }

  private isTypeInfoPointer(t: any): t is TypeInfo {
    return t instanceof TypeInfo && t.isPointer;
  }

  private isPrimitiveLike(t: any): boolean {
    return t?.kind === TypeKind.Primitive || t instanceof TypeInfo ||
      !t?.kind;
  }

  private typeSize(t: any): number {
    return typeof t?.size === "number" && t.size > 0 ? t.size : 32;
  }

  private inferConstType(val: number | string): any {
    if (typeof val === "number") {
      return TypeInfo.integer(32);
    }
    return {/* unknown */} as TypeDescriptor;
  }

  private inferReturnType(fn: FunctionNode): void {
    // gather all ReturnNode types
    const types: TypeDescriptor[] = [];
    this.collectReturnTypes(fn.body, types);
    if (types.length > 0) {
      // unify return types
      const ret = types[0];
      fn.typeInfo = ret;
      // Refine the rendered signature only when r2 had no return type; an
      // afsj-provided type is authoritative.
      const sig = fn.signature as any;
      // Only a display default may be refined from return statements; r2 and
      // Swift-mangled return types are authoritative.
      const source = sig?.returnTypeSource;
      if (sig && (source === "default" || source === undefined) && ret) {
        sig.returnType = ret;
      }
    }
  }

  private collectVarDecls(node: any): VariableDeclNode[] {
    const out: VariableDeclNode[] = [];
    this.collectVarDeclNodes(node, out);
    return out;
  }

  private collectReturnTypes(node: any, out: TypeDescriptor[]): void {
    if (!node || typeof node !== "object") return;
    if (node instanceof ReturnNode) {
      if (node.typeInfo) out.push(node.typeInfo);
      return;
    }
    if (node instanceof BlockNode) {
      node.statements.forEach((stmt) => this.collectReturnTypes(stmt, out));
      return;
    }
    if (node instanceof IfNode) {
      this.collectReturnTypes(node.thenBlock, out);
      this.collectReturnTypes(node.elseBlock, out);
      return;
    }
    if (node instanceof LoopNode) {
      this.collectReturnTypes(node.body, out);
      return;
    }
    if (node instanceof SwitchNode) {
      node.cases.forEach((c) => this.collectReturnTypes(c, out));
      return;
    }
    if (node instanceof SwitchCase) {
      this.collectReturnTypes(node.body, out);
    }
  }

  private collectVarDeclNodes(node: any, out: VariableDeclNode[]): void {
    if (!node || typeof node !== "object") return;
    if (node instanceof VariableDeclNode) {
      out.push(node);
      if (node.initializer) this.collectVarDeclNodes(node.initializer, out);
      return;
    }
    if (node instanceof BlockNode) {
      node.statements.forEach((stmt) => this.collectVarDeclNodes(stmt, out));
      return;
    }
    if (node instanceof IfNode) {
      this.collectVarDeclNodes(node.thenBlock, out);
      this.collectVarDeclNodes(node.elseBlock, out);
      return;
    }
    if (node instanceof LoopNode) {
      this.collectVarDeclNodes(node.init, out);
      this.collectVarDeclNodes(node.iter, out);
      this.collectVarDeclNodes(node.body, out);
      return;
    }
    if (node instanceof SwitchNode) {
      node.cases.forEach((c) => this.collectVarDeclNodes(c, out));
      return;
    }
    if (node instanceof SwitchCase) {
      this.collectVarDeclNodes(node.body, out);
    }
  }
}
