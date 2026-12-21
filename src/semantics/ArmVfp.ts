import { sameAstValue } from "../ast/ValueEquality.ts";
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  cloneAst,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  containsObservableEffect,
  countAst,
  rewriteExpressions,
  variableReadNames,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";

function conversion(
  node: ExprNode | undefined,
  operation: string,
): node is CallExpr {
  return node instanceof CallExpr && !node.callee &&
    node.func === `__reflow_esil_${operation}` &&
    node.args.length === 2 && node.args[1] instanceof ConstExpr &&
    [32, 64].includes(Number(node.args[1].value));
}
const floatType = (bits: number) =>
  new TypeInfo(bits === 32 ? "float" : "double", bits);
const isFloat = (node: ExprNode) =>
  /^(?:float|double)$/.test(node.typeInfo?.name || "") ||
  node instanceof CastExpr && /^(?:float|double)$/.test(node.toType.name);

// A strict positive interval excludes NaN, both infinities and -0.
// Stop at the first other statement: the parameter could change there.
function pruneBoundedTraps(branch: IfNode, parameters: Map<string, number>) {
  const pair = branch.condition;
  if (!(pair instanceof BinaryExpr && pair.op === "&&")) return;
  const { left, right } = pair;
  if (!(left instanceof BinaryExpr && left.left instanceof VarRefExpr)) return;
  const name = left.left.name;
  if (parameters.get(name) !== 64) return;
  const same = (v: ExprNode) => v instanceof VarRefExpr && v.name === name;
  const bound = (v: AstNode, op: string) =>
    v instanceof BinaryExpr && v.op === op && v.floatCompareBits === 64 &&
      same(v.left) && v.right instanceof ConstExpr &&
      typeof v.right.value === "number"
      ? v.right.value
      : NaN;
  const low = bound(left, ">");
  const high = bound(right, "<");
  if (!(low >= 0 && low < high && Number.isFinite(high))) return;

  // For a positive finite Double the sign and exponent fit in 0...2046.
  const word = (v: ExprNode) =>
    v instanceof CastExpr && v.toType.name === "uint64_t" ? v.expr : undefined;
  function exponentOverflow(test: AstNode) {
    if (!(test instanceof BinaryExpr && test.op === ">")) return false;
    const shift = word(test.left);
    const limit = word(test.right);
    return limit instanceof ConstExpr &&
      (limit.value === 2046 || limit.value === 2046n) &&
      shift instanceof BinaryExpr && shift.op === ">>" &&
      shift.right instanceof ConstExpr &&
      (shift.right.value === 52 || shift.right.value === 52n) &&
      shift.left instanceof CallExpr && !shift.left.callee &&
      shift.left.callKind === "pure-intrinsic" &&
      shift.left.func === "__reflow_float64_to_bits" &&
      shift.left.args.length === 1 && same(shift.left.args[0]);
  }
  const body = branch.thenBlock.statements;
  let count = 0;
  for (const guard of body) {
    if (!(guard instanceof IfNode) || guard.elseBlock) break;
    const [stmt, extra] = guard.thenBlock.statements;
    if (
      extra ||
      !(stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr &&
        stmt.expr.callKind === "system-effect" &&
        stmt.expr.func === "__reflow_control_trap" &&
        stmt.expr.doesNotReturn)
    ) break;
    const test = guard.condition;
    if (
      !(bound(test, "<=") <= low || bound(test, ">=") >= high ||
        exponentOverflow(test))
    ) break;
    count++;
  }
  if (count) body.splice(0, count);
}

/** ESIL stores VFP registers as bits; source expressions use floating values. */
export function recoverArmVfpValues(
  fn: FunctionNode,
  aarch64 = false,
  deadCode = false,
): void {
  const registers = new Map<string, number>();
  // r2 also names stack objects after libc parameters (e.g. strcspn's
  // s1). Neither an array nor an address-taken local is an FP register.
  const locals = new Set<string>();
  const scalar = (name: string) => {
    if (aarch64 && /^[sd]\d+$/.test(name)) {
      registers.set(name, name[0] === "s" ? 32 : 64);
    }
  };
  // Parameters the signature already declares as floating values.
  const floatParameters = new Map<string, number>();
  for (const parameter of fn.signature.parameters) {
    scalar(parameter.name);
    if (parameter.type?.isPointer) locals.add(parameter.name);
    const name = parameter.type?.name;
    if (
      aarch64 && !parameter.type?.isPointer && name &&
      /^(?:[Dd]ouble|[Ff]loat)$/.test(name)
    ) {
      floatParameters.set(
        parameter.name,
        name.toLowerCase() === "float" ? 32 : 64,
      );
    }
  }
  walkAst(fn.body, (node) => {
    if (node instanceof VarRefExpr) scalar(node.name);
    if (node instanceof VariableDeclNode) {
      scalar(node.name);
      if (node.typeInfo.isArray) locals.add(node.name);
    }
    if (
      node instanceof UnaryExpr && node.op === "&" &&
      node.operand instanceof VarRefExpr
    ) locals.add(node.operand.name);
    if (
      node instanceof CallExpr && conversion(node, "f2d") &&
      node.args[0] instanceof VarRefExpr && /^[sd]\d+$/.test(node.args[0].name)
    ) {
      registers.set(
        node.args[0].name,
        Number((node.args[1] as ConstExpr).value),
      );
    }
    const { name: target, value: source } = variableWrite(node) ?? {};
    if (
      target && /^[sd]\d+$/.test(target) && source instanceof CallExpr &&
      conversion(source, "d2f")
    ) registers.set(target, Number((source.args[1] as ConstExpr).value));
  });
  if (aarch64) { for (const name of locals) registers.delete(name); }
  const fromBits = (value: ExprNode, bits: number): ExprNode => {
    const type = floatType(bits);
    if (isFloat(value)) return value;
    if (
      aarch64 && value instanceof BinaryExpr && value.floating &&
      ["+", "-", "*", "/"].includes(value.op)
    ) {
      // `fadd d0, d0, d2` is ESIL `d2,d0,F+`: already a floating value.
      value.typeInfo = type;
      return value;
    }
    if (value instanceof VarRefExpr && registers.has(value.name)) {
      return new VarRefExpr(value.addrRange, value.name, type);
    }
    if (
      value instanceof VarRefExpr &&
      floatParameters.get(value.name) === bits
    ) return new VarRefExpr(value.addrRange, value.name, type);
    if (aarch64 && value instanceof ConditionalExpr) {
      // `fcsel`, or a `csel` of bit patterns moved by `fmov`.
      return new ConditionalExpr(
        value.addrRange,
        value.condition,
        fromBits(value.whenTrue as ExprNode, bits),
        fromBits(value.whenFalse as ExprNode, bits),
        type,
      );
    }
    if (value instanceof MemExpr && !value.hardwareRegister) {
      return new MemExpr(value.addrRange, value.expr, type);
    }
    if (value instanceof ConstExpr && typeof value.value !== "string") {
      const view = new DataView(new ArrayBuffer(8));
      if (bits === 32) view.setUint32(0, Number(value.value) >>> 0, true);
      else view.setBigUint64(0, BigInt.asUintN(64, BigInt(value.value)), true);
      return new ConstExpr(
        value.addrRange,
        bits === 32 ? view.getFloat32(0, true) : view.getFloat64(0, true),
        type,
      );
    }
    return new CallExpr(value.addrRange, `__reflow_bits_to_float${bits}`, [
      value,
    ], type);
  };
  const toBits = (value: ExprNode, bits: number) => {
    const call = new CallExpr(
      value.addrRange,
      `__reflow_float${bits}_to_bits`,
      [value],
      TypeInfo.integer(bits, false),
    );
    call.callKind = "pure-intrinsic";
    return call;
  };
  rewriteExpressions(fn.body, (node) => {
    // A write to Sn clears the upper half of Dn. The source select
    // already returns a float. A mapped image can even give the mask
    // a symbol, so use its original absolute value when available.
    if (
      aarch64 && node instanceof BinaryExpr && node.op === BinaryOperator.And &&
      node.left instanceof ConditionalExpr &&
      (node.right instanceof ConstExpr &&
          typeof node.right.value !== "string" &&
          Number(node.right.value) === 0xffffffff ||
        node.right instanceof UnaryExpr &&
          node.right.op === UnaryOperator.AddressOf &&
          node.right.operand instanceof VarRefExpr &&
          node.right.address?.absolute === 0xffffffff) &&
      [node.left.whenTrue, node.left.whenFalse].every((v) =>
        v.typeInfo?.name === "float" && !v.typeInfo.isPointer
      )
    ) {
      node.left.typeInfo = floatType(32);
      return node.left;
    }
    // An LSR of the integer view of a floating parameter consumes its
    // representation. An explicit FCVT already has a floating operand.
    if (
      aarch64 && node instanceof BinaryExpr && node.op === ">>" &&
      node.left instanceof CastExpr && node.left.expr instanceof VarRefExpr
    ) {
      const input = node.left.expr;
      const bits = floatParameters.get(input.name);
      if (
        bits && input.typeInfo?.name === `int${bits}_t` &&
        node.left.toType.name === `uint${bits}_t`
      ) node.left = toBits(input, bits);
    }
    if (conversion(node, "f2d")) {
      return fromBits(node.args[0], Number((node.args[1] as ConstExpr).value));
    }
    if (conversion(node, "d2f")) {
      const bits = Number((node.args[1] as ConstExpr).value);
      if (
        bits === 64 && isFloat(node.args[0]) &&
        /^double$/.test(
          (node.args[0] instanceof CastExpr
            ? node.args[0].toType.name
            : node.args[0].typeInfo?.name) ?? "",
        )
      ) return node.args[0];
      return new CastExpr(
        node.addrRange,
        floatType(Number((node.args[1] as ConstExpr).value)),
        node.args[0],
      );
    }
    if (
      aarch64 && node instanceof BinaryExpr && /^(==|!=|<=?|>=?)$/.test(node.op)
    ) {
      // A propagated fmov immediate can reach the comparison before
      // the instruction's original floating operand is mapped.
      for (const side of ["left", "right"] as const) {
        const other = node[side === "left" ? "right" : "left"];
        const v = node[side];
        if (
          v instanceof ConstExpr && !isFloat(v) &&
          (typeof v.value === "bigint" || Number.isSafeInteger(v.value))
        ) {
          if (node.floatCompareBits) {
            node[side] = fromBits(v, node.floatCompareBits);
          } else if (
            v.doubleValue !== undefined && other instanceof VarRefExpr &&
            (registers.get(other.name) ?? floatParameters.get(other.name)) ===
              64
          ) node[side] = fromBits(v, 64);
        }
      }
    }
    if (aarch64 && node instanceof BinaryExpr && node.floating) {
      // A conditional select can have been inlined into the FP consumer.
      for (const side of ["left", "right"] as const) {
        const operand = node[side];
        if (
          operand instanceof ConditionalExpr &&
          [operand.whenTrue, operand.whenFalse].some((arm) =>
            arm instanceof ConstExpr && arm.doubleValue !== undefined
          )
        ) {
          node[side] = fromBits(operand, 64);
        }
      }
    }
    if (node instanceof VarRefExpr && registers.has(node.name)) {
      node.typeInfo = floatType(registers.get(node.name)!);
    }
    if (
      aarch64 && node instanceof BinaryExpr && node.floating &&
      (node.left instanceof ConstExpr || node.right instanceof ConstExpr)
    ) {
      // `fmov d1, #3.0; fdiv d0, d2, d1` propagates the bit pattern.
      const width = (side: ExprNode) =>
        side instanceof ConstExpr
          ? undefined
          : isFloat(side)
          ? Number(side.typeInfo?.size) || undefined
          : side instanceof VarRefExpr
          ? registers.get(side.name) ?? floatParameters.get(side.name)
          : undefined;
      const bits = width(node.left) ?? width(node.right) ?? 64;
      node.left = fromBits(node.left, bits);
      node.right = fromBits(node.right, bits);
    }
    return node;
  });
  walkAst(fn.body, (node) => {
    if (deadCode && floatParameters.size && node instanceof IfNode) {
      pruneBoundedTraps(node, floatParameters);
    }
    const target = variableWrite(node)?.name;
    const bits = target && registers.get(target);
    if (!bits) return;
    if (node instanceof VariableDeclNode) {
      node.typeInfo = floatType(bits);
      if (node.initializer) {
        node.initializer = fromBits(node.initializer as ExprNode, bits);
      }
    } else if (node instanceof AssignmentNode) {
      node.value = fromBits(node.value as ExprNode, bits);
    }
  });
  if (
    fn.signature.returnTypeSource === "r2" &&
    /^u?int\d*_t$|^int$|^unsigned int$/.test(fn.signature.returnType.name)
  ) {
    walkAst(fn.body, (node) => {
      if (
        node instanceof ReturnNode && node.expr instanceof ExprNode &&
        isFloat(node.expr)
      ) {
        const bits = Number(node.expr.typeInfo?.size) || 32;
        node.expr = toBits(node.expr, bits);
      }
    });
  }
  if (aarch64 && /^(double|float)$/i.test(fn.signature.returnType.name)) {
    const bits = /^double$/i.test(fn.signature.returnType.name) ? 64 : 32;
    walkAst(fn.body, (node) => {
      if (
        node instanceof ReturnNode && node.expr instanceof ConstExpr &&
        typeof node.expr.value !== "string" && !isFloat(node.expr) &&
        (typeof node.expr.value === "bigint" ||
          Number.isInteger(node.expr.value))
      ) {
        node.expr = fromBits(node.expr, bits);
      }
    });
  }
  recoverVfpConditions(fn);
}

interface FloatComparison {
  left: ExprNode;
  right: ExprNode;
  definitions: VariableDeclNode[];
  predicates: Map<number, string>;
}
const integer = (node: ExprNode, n: number) =>
  node instanceof ConstExpr && node.value === n;
function comparison(
  value: ExprNode,
): { left: ExprNode; right: ExprNode } | undefined {
  if (!(value instanceof BinaryExpr) || value.op !== "|") return;
  const low = value.left, flags = value.right;
  if (
    !(low instanceof BinaryExpr) || low.op !== "&" ||
    !(low.left instanceof VarRefExpr) || low.left.name !== "fpscr" ||
    !integer(low.right, 0x0fffffff) ||
    !(flags instanceof ConditionalExpr) || !integer(flags.whenFalse, 0x30000000)
  ) return;
  const equal = flags.whenTrue;
  if (
    !(equal instanceof ConditionalExpr) || !integer(equal.whenTrue, 0x60000000)
  ) return;
  const less = equal.whenFalse;
  if (
    !(less instanceof ConditionalExpr) || !integer(less.whenTrue, 0x80000000) ||
    !integer(less.whenFalse, 0x20000000) ||
    !(less.condition instanceof BinaryExpr) || less.condition.op !== "<" ||
    !(equal.condition instanceof BinaryExpr) || equal.condition.op !== "=="
  ) return;
  const a = less.condition.left, b = less.condition.right;
  if (containsObservableEffect(a) || containsObservableEffect(b)) return;
  if (
    !sameAstValue(equal.condition.left, a) ||
    !sameAstValue(equal.condition.right, b)
  ) return;
  const ordered = flags.condition;
  const selfEqual = (node: ExprNode): node is BinaryExpr =>
    node instanceof BinaryExpr && node.op === "==" &&
    sameAstValue(node.left, node.right);
  if (
    !(ordered instanceof BinaryExpr) || ordered.op !== "&" ||
    !selfEqual(ordered.left) || !selfEqual(ordered.right)
  ) return;
  const x = ordered.left.left, y = ordered.right.left;
  if (
    !(sameAstValue(x, a) && sameAstValue(y, b) ||
      sameAstValue(x, b) && sameAstValue(y, a))
  ) return;
  return { left: a, right: b };
}
function flagMask(node: ExprNode): number | undefined {
  if (!(node instanceof BinaryExpr) || node.op !== "&") return;
  const shift = integer(node.left, 1)
    ? node.right
    : integer(node.right, 1)
    ? node.left
    : undefined;
  if (!(shift instanceof BinaryExpr) || shift.op !== ">>") return;
  const source =
    shift.left instanceof CastExpr && shift.left.toType.name === "uint32_t"
      ? shift.left.expr
      : shift.left;
  if (
    !(source instanceof VarRefExpr) || source.name !== "fpscr" ||
    !(shift.right instanceof ConstExpr)
  ) return;
  return ({ 31: 1, 30: 2, 29: 14, 28: 8 } as Record<number, number>)[
    Number(shift.right.value)
  ];
}
/** Recover comparisons only when every FPSCR read is a modeled NZCV test. */
function recoverVfpConditions(fn: FunctionNode): void {
  const body = cloneAst(fn.body);
  const replacements = new Map<AssignmentNode, FloatComparison>();
  const names = variableReadNames(body);
  walkAst(body, (node) => {
    if (node instanceof VariableDeclNode) names.add(node.name);
  });
  for (const p of fn.signature.parameters) names.add(p.name);
  let serial = 0;
  const predicate = (
    state: FloatComparison,
    mask: number,
    range: [number, number],
  ): ExprNode => {
    if (mask === 0 || mask === 15) {
      return new ConstExpr(range, mask === 15 ? 1 : 0, TypeInfo.boolean());
    }
    let name = state.predicates.get(mask);
    if (!name) {
      let value: ExprNode | undefined;
      const comparisons: [number, BinaryOperator][] = [
        [1, BinaryOperator.Lt],
        [3, BinaryOperator.Le],
        [2, BinaryOperator.Eq],
        [13, BinaryOperator.Ne],
        [4, BinaryOperator.Gt],
        [6, BinaryOperator.Ge],
      ];
      for (const [truth, op] of comparisons) {
        if (mask === truth || mask === (15 ^ truth)) {
          value = new BinaryExpr(
            range,
            op,
            state.left,
            state.right,
            TypeInfo.boolean(),
          );
          if (mask !== truth) {
            value = new UnaryExpr(
              range,
              UnaryOperator.LogicalNot,
              value,
              TypeInfo.boolean(),
            );
          }
          break;
        }
      }
      if (!value && (mask === 8 || mask === 7)) {
        value = new BinaryExpr(
          range,
          BinaryOperator.Or,
          new BinaryExpr(range, BinaryOperator.Ne, state.left, state.left),
          new BinaryExpr(range, BinaryOperator.Ne, state.right, state.right),
          TypeInfo.boolean(),
        );
        if (mask === 7) {
          value = new UnaryExpr(range, UnaryOperator.LogicalNot, value);
        }
      }
      if (!value) {
        const atoms = [BinaryOperator.Lt, BinaryOperator.Eq, BinaryOperator.Gt];
        for (let bit = 0; bit < 4; bit++) {
          if (!(mask & (1 << bit))) continue;
          const atom = bit < 3
            ? new BinaryExpr(range, atoms[bit], state.left, state.right)
            : new BinaryExpr(
              range,
              BinaryOperator.Or,
              new BinaryExpr(range, BinaryOperator.Ne, state.left, state.left),
              new BinaryExpr(
                range,
                BinaryOperator.Ne,
                state.right,
                state.right,
              ),
            );
          value = value
            ? new BinaryExpr(range, BinaryOperator.Or, value, atom)
            : atom;
        }
      }
      do {
        name = `vfp_condition_${serial++}`;
      } while (names.has(name));
      names.add(name);
      state.predicates.set(mask, name);
      state.definitions.push(
        new VariableDeclNode(range, name, TypeInfo.boolean(), value!),
      );
    }
    return new VarRefExpr(range, name, TypeInfo.boolean());
  };
  type Alias = { state: FloatComparison; mask: number };
  const visit = (
    block: BlockNode,
    incoming?: FloatComparison,
    incomingAliases = new Map<string, Alias>(),
  ) => {
    let active = incoming;
    const aliases = new Map(incomingAliases);
    const truth = (node: ExprNode): number | undefined => {
      if (!active) return;
      const flag = flagMask(node);
      if (flag !== undefined) return flag;
      if (node instanceof VarRefExpr) {
        const alias = aliases.get(node.name);
        return alias?.state === active ? alias.mask : undefined;
      }
      if (node instanceof ConstExpr && (node.value === 0 || node.value === 1)) {
        return node.value ? 15 : 0;
      }
      if (node instanceof UnaryExpr && node.op === "!") {
        const mask = truth(node.operand);
        return mask === undefined ? undefined : mask ^ 15;
      }
      if (!(node instanceof BinaryExpr)) return;
      const a = truth(node.left), b = truth(node.right);
      if (a === undefined || b === undefined) return;
      switch (node.op) {
        case "&":
        case "&&":
          return a & b;
        case "|":
        case "||":
          return a | b;
        case "^":
        case "!=":
          return a ^ b;
        case "==":
          return (a ^ b) ^ 15;
      }
    };
    const rewrite = (node: AstNode) =>
      rewriteExpressions(node, (expr) => {
        const mask = flagMask(expr);
        return active && mask !== undefined
          ? predicate(active, mask, expr.addrRange)
          : expr;
      });
    for (const node of block.statements) {
      if (
        node instanceof AssignmentNode && node.target instanceof VarRefExpr &&
        node.target.name === "fpscr"
      ) {
        const operands = comparison(node.value as ExprNode);
        active = operands &&
          { ...operands, definitions: [], predicates: new Map() };
        if (active) replacements.set(node, active);
        continue;
      }
      if (node instanceof IfNode) {
        const mask = truth(node.condition as ExprNode);
        node.condition = active && mask !== undefined
          ? predicate(active, mask, node.condition.addrRange)
          : rewrite(node.condition);
        visit(node.thenBlock, active, aliases);
        if (node.elseBlock) visit(node.elseBlock, active, aliases);
        walkAst(node, (child) => {
          if (
            child instanceof AssignmentNode &&
            child.target instanceof VarRefExpr
          ) {
            aliases.delete(child.target.name);
            if (child.target.name === "fpscr") active = undefined;
          }
        });
        continue;
      }
      const target =
        node instanceof AssignmentNode && node.target instanceof VarRefExpr
          ? node.target.name
          : node instanceof VariableDeclNode
          ? node.name
          : undefined;
      const value = node instanceof AssignmentNode
        ? node.value
        : node instanceof VariableDeclNode
        ? node.initializer
        : undefined;
      const mask = value && truth(value as ExprNode);
      if (target) {
        if (active && mask !== undefined) {
          aliases.set(target, { state: active, mask });
        } else aliases.delete(target);
      }
      rewrite(node);
      for (const statements of childStatementLists(node)) {
        visit(new BlockNode(node.addrRange, statements));
      }
    }
  };
  visit(body);
  if (!replacements.size) return;
  const replace = (block: BlockNode) => {
    block.statements = block.statements.flatMap((node) =>
      replacements.get(node as AssignmentNode)?.definitions ?? [node]
    );
    for (const node of block.statements) {
      for (const statements of childStatementLists(node)) {
        const nested = new BlockNode(node.addrRange, statements);
        replace(nested);
        statements.splice(0, statements.length, ...nested.statements);
      }
    }
  };
  replace(body);
  if (
    countAst(
      body,
      (node) => node instanceof VarRefExpr && node.name === "fpscr",
    )
  ) return;
  const cleanup = (block: BlockNode) => {
    for (const node of block.statements) {
      for (const statements of childStatementLists(node)) {
        const nested = new BlockNode(node.addrRange, statements);
        cleanup(nested);
        statements.splice(0, statements.length, ...nested.statements);
      }
    }
    for (let i = 0; i + 1 < block.statements.length; i++) {
      const a = block.statements[i], b = block.statements[i + 1];
      if (
        a instanceof IfNode && b instanceof IfNode && !a.elseBlock &&
        !b.elseBlock &&
        a.condition instanceof VarRefExpr &&
        b.condition instanceof VarRefExpr &&
        a.condition.name === b.condition.name &&
        a.condition.name.startsWith("vfp_condition_")
      ) {
        a.thenBlock.statements.push(...b.thenBlock.statements);
        block.statements.splice(i + 1, 1);
        i--;
      }
    }
  };
  cleanup(body);
  for (let changed = true; changed;) {
    changed = false;
    const reads = variableReadNames(body);
    const prune = (block: BlockNode) => {
      block.statements = block.statements.filter((node) => {
        const { name, value } = variableWrite(node) ?? {};
        if (
          name && /^(?:fpscr|[nzcv]f|vfp_condition_\d+)$/.test(name) &&
          !reads.has(name) && (!value || !containsObservableEffect(value))
        ) {
          changed = true;
          return false;
        }
        return true;
      });
      for (let i = 0; i + 1 < block.statements.length; i++) {
        const declaration = block.statements[i],
          branch = block.statements[i + 1];
        if (
          declaration instanceof VariableDeclNode &&
          declaration.name.startsWith("vfp_condition_") &&
          declaration.initializer &&
          branch instanceof IfNode && branch.condition instanceof VarRefExpr &&
          branch.condition.name === declaration.name &&
          countAst(
              body,
              (node) =>
                node instanceof VarRefExpr && node.name === declaration.name,
            ) ===
            1
        ) {
          branch.condition = declaration.initializer;
          block.statements.splice(i, 1);
          changed = true;
          i--;
        }
      }
      for (const node of block.statements) {
        for (const statements of childStatementLists(node)) {
          const nested = new BlockNode(node.addrRange, statements);
          prune(nested);
          statements.splice(0, statements.length, ...nested.statements);
        }
      }
    };
    prune(body);
  }
  fn.body = body;
}
