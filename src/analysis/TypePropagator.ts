// src/analysis/TypePropagator.ts
// -----------------------------------------------------------------------------
// Performs type inference/propagation on the high-level AST.
// Fills in typeInfo for expressions, statements, and variables based on usage.
// -----------------------------------------------------------------------------

import {
  ArrayAccessExpr,
  AssignmentNode,
  AstVisitor,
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
} from "../ast/HighLevelAST.js";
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
} from "../ir/IRTypes.js";
import { TypeInfo } from "../ir/IR.js";
import { Logger } from "../utils/Logger.js";

export class TypePropagator {
  private log = new Logger("TypePropagator");
  // variable types may be TypeDescriptor or TypeInfo; use any
  private varTypes = new Map<string, any>();
  private fnType?: FunctionType;

  propagate(fn: FunctionNode): void {
    this.log.info(`Propagating types for function ${fn.name}`);
    // Initialize variable types from signature
    this.fnType = fn.signature;
    for (const param of fn.signature.parameters) {
      this.varTypes.set(param.name, param.type);
    }
    // Initialize from local declarations
    this.collectVarDecls(fn.body).forEach((v) => {
      this.varTypes.set(v.name, v.typeDesc);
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
      // propagate type: dst variable gets src type if variable
      if (node.target instanceof VarRefExpr) {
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
    } // VariableDeclNode, Break, Continue no inference needed
  }

  // Infer expression type; may return TypeDescriptor or TypeInfo
  private inferExpr(expr: any): any {
    if (expr instanceof ConstExpr) {
      const t = expr.typeInfo ?? this.inferConstType(expr.value);
      expr.typeInfo = t;
      return t;
    }
    if (expr instanceof VarRefExpr) {
      const t = this.varTypes.get(expr.name) ?? TypeInfo.integer(32);
      expr.typeInfo = t;
      return t;
    }
    if (expr instanceof MemberAccessExpr) {
      const objT = this.inferExpr(expr.object);
      if (objT.kind === TypeKind.Struct) {
        const st = objT as StructType;
        const field = st.fields.find((f) => f.name === expr.member);
        if (field) {
          expr.typeInfo = field.type;
          return field.type;
        }
      }
      // fallback pointer to underlying
      if (objT.kind === TypeKind.Pointer) {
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
      if (arrT.kind === TypeKind.Array) {
        const at = arrT as ArrayType;
        expr.typeInfo = at.elementType;
        return at.elementType;
      }
      if (arrT.kind === TypeKind.Pointer) {
        const pt = arrT as PointerType;
        expr.typeInfo = pt.to;
        return pt.to;
      }
      return expr.typeInfo = arrT;
    }
    if (expr instanceof UnaryExpr) {
      const ot = this.inferExpr(expr.operand);
      expr.typeInfo = ot;
      return ot;
    }
    if (expr instanceof BinaryExpr) {
      const lt = this.inferExpr(expr.left);
      const rt = this.inferExpr(expr.right);
      let res: TypeDescriptor;
      if (lt.kind === TypeKind.Pointer && rt.kind === TypeKind.Primitive) {
        res = lt;
      } else if (
        rt.kind === TypeKind.Pointer && lt.kind === TypeKind.Primitive
      ) {
        res = rt;
      } else if (lt.kind === rt.kind) {
        res = lt;
      } else {
        // promote to primitive of max size
        const lsz = (lt as PrimitiveType).size || 32;
        const rsz = (rt as PrimitiveType).size || 32;
        // Cast to satisfy TypeDescriptor type
        res = TypeInfo.integer(Math.max(lsz, rsz)) as any;
      }
      expr.typeInfo = res;
      return res;
    }
    if (expr instanceof CallExpr) {
      // if function signature known
      const sig = this.fnType;
      if (sig && sig.parameters.find((p) => p.name === expr.func)) {
        expr.typeInfo = sig.returnType;
        return sig.returnType;
      }
      // fallback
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

  private inferConstType(val: number | string): any {
    if (typeof val === "number") {
      return TypeInfo.integer(32);
    }
    return {/* unknown */} as TypeDescriptor;
  }

  private inferReturnType(fn: FunctionNode): void {
    // gather all ReturnNode types
    const types: TypeDescriptor[] = [];
    const visitor: AstVisitor = {
      visitReturn: (n) => {
        if (n.typeInfo) types.push(n.typeInfo);
      },
    };
    fn.accept(visitor);
    if (types.length > 0) {
      // unify return types
      const ret = types[0];
      fn.typeInfo = ret;
      // Cast to satisfy signature returnType type
      fn.signature.returnType = ret as any;
    }
  }

  private collectVarDecls(node: any): VariableDeclNode[] {
    const out: VariableDeclNode[] = [];
    const visitor: AstVisitor = {
      visitVariableDecl: (n) => out.push(n),
    };
    node.accept(visitor);
    return out;
  }
}
