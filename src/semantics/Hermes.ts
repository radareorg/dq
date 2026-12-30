// Source-level lifting for Hermes bytecode. The HBC architecture exposes
// decoded operands through OPEX; these facts preserve distinctions that ESIL
// intentionally cannot express, such as strict equality, property names,
// frame parameters, and the implicit call-frame arguments.

import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  NullishExpr,
  ReturnNode,
  ThrowNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  forEachStatementList,
  someAst,
  variableWrite,
} from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  NullishExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import type {
  DecodedOperand,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";

type Range = [number, number];
type HermesStatement =
  | AssignmentNode
  | ExprStmtNode
  | ReturnNode
  | ThrowNode
  | GotoNode
  | IfNode;

export interface HermesSemanticsContext {
  r2?: Pick<Radare2Interface, "getStringAt" | "getNameAt">;
  instructions?: readonly IRInstruction[];
  parameterNames?: readonly string[];
  stringByteLength?: number;
  /** Hermes uses SaveGenerator for both generator yield and async await. */
  isAsyncFunction?: boolean;
}

// JS new already performs prototype lookup and chooses the returned
// object. Elide the VM pair only when its temporary has no other use.
export function recoverHermesConstructors(block: BlockNode) {
  forEachStatementList(block, (list) => {
    for (let i = 2; i < list.length; i++) {
      const select = variableWrite(list[i]);
      const pick = select?.value;
      if (
        !(pick instanceof CallExpr) || pick.callee ||
        pick.func !== "select_object" || pick.args.length !== 2
      ) continue;
      const init = list[i - 2];
      const setup = variableWrite(init), invoke = variableWrite(list[i - 1]);
      const create = setup?.value, construct = invoke?.value;
      if (
        !setup || !invoke || select?.name !== invoke.name ||
        setup.name === invoke.name ||
        !(construct instanceof CallExpr && construct.constructorCall &&
          construct.callee instanceof VarRefExpr) ||
        !(create instanceof CallExpr) || create.callee ||
        create.func !== "new_this" || create.args.length !== 1
      ) continue;
      const proto = create.args[0], [receiver, result] = pick.args;
      if (
        !(proto instanceof MemberAccessExpr) || proto.member !== "prototype" ||
        !(proto.object instanceof VarRefExpr) ||
        !(receiver instanceof VarRefExpr) || receiver.name !== setup.name ||
        !(result instanceof VarRefExpr) || result.name !== invoke.name ||
        countAst(
            block,
            (node) => node instanceof VarRefExpr && node.name === setup.name,
          ) !== (init instanceof AssignmentNode ? 2 : 1)
      ) continue;
      const alias = proto.object.name !== construct.callee.name;
      if (alias) {
        // A saved constructor can survive after its prototype read has
        // been propagated. Only fold an adjacent, single-use local copy.
        const saved = list[i - 3], name = construct.callee.name;
        if (
          !(saved instanceof VariableDeclNode) || saved.name !== name ||
          !(saved.initializer instanceof VarRefExpr) ||
          saved.initializer.name !== proto.object.name ||
          setup.name === proto.object.name ||
          countAst(block, (n) => n instanceof VarRefExpr && n.name === name) !==
            1
        ) continue;
        construct.callee = saved.initializer;
        construct.func = saved.initializer.name;
      }
      list.splice(i, 1);
      const removed = alias ? 2 : 1;
      list.splice(i - 1 - removed, removed);
      i -= 1 + removed;
    }
  });
}

/**
 * Recover Hermes's GetPNameList/GetNextPName protocol as JavaScript `for in`.
 * The bytecode uses an outer empty-list guard and an inner multi-latch cycle;
 * retaining those opaque helpers would leave their output registers implicit.
 */
export function recoverHermesForIn(block: BlockNode): void {
  forEachStatementList(block, (statements) => {
    for (let index = 0; index + 1 < statements.length; index++) {
      const setup = callStatement(statements[index], "__getPropertyNames");
      if (!setup || setup.args.length !== 4) continue;

      const guard = statements[index + 1];
      let loop: AstNode | undefined = statements[index + 2];
      let consumed = 3;
      let structuredGuard = false;
      if (guard.kind === AstKind.If) {
        const conditional = guard as IfNode;
        if (
          !conditional.elseBlock &&
          conditional.thenBlock.statements.length === 1 &&
          conditional.thenBlock.statements[0].kind === AstKind.Loop &&
          propertyListAvailable(conditional.condition, setup.args[0])
        ) {
          loop = conditional.thenBlock.statements[0];
          consumed = 2;
          structuredGuard = true;
        }
      }
      if (guard.kind !== AstKind.If || loop?.kind !== AstKind.Loop) continue;
      const loopNode = loop as LoopNode;
      if (loopNode.loopType !== LoopType.While) continue;
      const nextIndex = loopNode.body.statements.findIndex((statement) =>
        callStatement(statement, "__getNextPropertyName") !== undefined
      );
      const next = callStatement(
        loopNode.body.statements[nextIndex],
        "__getNextPropertyName",
      );
      const exhausted = loopNode.body.statements[nextIndex + 1];
      if (
        nextIndex < 0 || !next || next.args.length !== 5 ||
        !(next.args[0] instanceof VarRefExpr) ||
        exhausted?.kind !== AstKind.If ||
        !setup.args.every((slot, i) => sameVariable(slot, next.args[i + 1])) ||
        (!structuredGuard &&
          !singleControlTransfer(guard as IfNode, AstKind.Goto)) ||
        !singleControlTransfer(exhausted as IfNode, AstKind.Break)
      ) {
        continue;
      }

      // Each advance depends on the state created by the setup call.
      if (
        someAst(loopNode.body, (node) => {
          const write = variableWrite(node);
          return !!write &&
            setup.args.some((slot) =>
              slot instanceof VarRefExpr && slot.name === write.name
            );
        })
      ) continue;
      loopNode.loopType = LoopType.ForIn;
      loopNode.iterationVariable = next.args[0];
      loopNode.iterable = setup.args[1];
      loopNode.condition = undefined;
      // Loop recovery can retain assignments from the loop header before the
      // VM advances its property-name cursor. They still execute once per
      // iteration, so remove only the iterator helper and exhaustion branch.
      loopNode.body.statements.splice(nextIndex, 2);
      statements.splice(index, consumed, loopNode);
    }
  }, "post");
}

function callStatement(
  statement: AstNode | undefined,
  name: string,
): CallExpr | undefined {
  if (statement?.kind !== AstKind.ExprStmt) return undefined;
  const expression = (statement as ExprStmtNode).expr;
  return expression instanceof CallExpr && expression.func === name
    ? expression
    : undefined;
}

function singleControlTransfer(node: IfNode, kind: AstKind): boolean {
  return !node.elseBlock && node.thenBlock.statements.length === 1 &&
    node.thenBlock.statements[0].kind === kind;
}

function sameVariable(left: ExprNode, right: ExprNode): boolean {
  return left instanceof VarRefExpr && right instanceof VarRefExpr &&
    left.name === right.name;
}

/** Match the structured form of `if (cursor !== undefined)`. */
function propertyListAvailable(condition: AstNode, cursor: ExprNode): boolean {
  if (!(condition instanceof BinaryExpr)) return false;
  if (
    condition.op !== BinaryOperator.Ne &&
    condition.op !== BinaryOperator.StrictNe
  ) {
    return false;
  }
  const undefinedValue = (node: AstNode): boolean =>
    node instanceof NullishExpr && node.literalKind === "undefined";
  return (
    sameVariable(condition.left, cursor) &&
    undefinedValue(condition.right)
  ) || (
    undefinedValue(condition.left) &&
    sameVariable(condition.right, cursor)
  );
}

const BINARY_OPS: Readonly<Record<string, BinaryOperator>> = {
  add: BinaryOperator.Add,
  add_n: BinaryOperator.Add,
  sub: BinaryOperator.Sub,
  sub_n: BinaryOperator.Sub,
  mul: BinaryOperator.Mul,
  mul_n: BinaryOperator.Mul,
  div: BinaryOperator.Div,
  div_n: BinaryOperator.Div,
  mod: BinaryOperator.Mod,
  eq: BinaryOperator.Eq,
  neq: BinaryOperator.Ne,
  strict_eq: BinaryOperator.StrictEq,
  strict_neq: BinaryOperator.StrictNe,
  less: BinaryOperator.Lt,
  less_eq: BinaryOperator.Le,
  greater: BinaryOperator.Gt,
  greater_eq: BinaryOperator.Ge,
  l_shift: BinaryOperator.Shl,
  lshift: BinaryOperator.Shl,
  r_shift: BinaryOperator.Shr,
  rshift: BinaryOperator.Shr,
  u_rshift: BinaryOperator.UShr,
  urshift: BinaryOperator.UShr,
  bit_and: BinaryOperator.And,
  bit_xor: BinaryOperator.Xor,
  bit_or: BinaryOperator.Or,
  instance_of: BinaryOperator.InstanceOf,
  is_in: BinaryOperator.In,
};

const UNARY_OPS: Readonly<Record<string, UnaryOperator>> = {
  negate: UnaryOperator.Neg,
  not: UnaryOperator.LogicalNot,
  bit_not: UnaryOperator.BitwiseNot,
  type_of: UnaryOperator.TypeOf,
};

const CALL_ONE: Readonly<Record<string, string>> = {
  to_number: "Number",
  to_numeric: "to_numeric",
  to_int32: "to_int32",
  add_empty_string: "String",
  coerce_this_ns: "coerce_this",
  coerce_this_n_s: "coerce_this",
  new_object_with_parent: "Object.create",
  direct_eval: "eval",
  iterator_begin: "iterator_begin",
};

/** These VM writes have no faithful integer ESIL representation. */
export function liftHermesValues(inst: IRInstruction): void {
  const op = canonicalMnemonic(inst);
  const [dst, src, rhs] = rawOperands(inst);
  const reg = (operand: DecodedOperand | undefined) => {
    if (operand?.type !== "reg" || typeof operand.value !== "string") return;
    const name = operand.value;
    const register = inst.operands.find((v): v is IRRegister =>
      v instanceof IRRegister && v.name === name
    );
    return new RegisterExpression(register ?? new IRRegister(name, 0));
  };
  const target = reg(dst);
  if (!target) return;
  let value: IRExpression | undefined;
  switch (op) {
    case "load_const_null":
    case "load_const_undefined":
      value = new NullishExpression(
        op === "load_const_null" ? "null" : "undefined",
      );
      break;
    case "load_const_zero":
      // No machine width: do not fold VM arithmetic as wrapping integer math.
      value = new ConstantExpression(new IRConstant(0, 0));
      break;
    case "mov":
      value = reg(src);
      break;
    case "eq":
    case "neq":
    case "strict_eq":
    case "strict_neq": {
      const left = reg(src), right = reg(rhs);
      if (left && right) {
        value = new BinaryOpExpression(BINARY_OPS[op], left, right);
      }
      break;
    }
  }
  if (!value) return;
  inst.opcode = IROpcode.Assign;
  inst.expr = new AssignExpression(target, value);
  inst.exprs = undefined;
  inst.unlifted = undefined;
}

/** Map one HBC instruction to source-level AST, or leave it to generic IR. */
export function mapHermesInstruction(
  inst: IRInstruction,
  context: HermesSemanticsContext,
): HermesStatement | null | undefined {
  const mnemonic = canonicalMnemonic(inst);
  if (!mnemonic) return undefined;
  const operands = rawOperands(inst);
  const range: Range = [inst.addr, inst.endAddr];
  const expr = (index: number): ExprNode =>
    operandExpression(range, operands[index], context);
  const assign = (value: ExprNode): AssignmentNode | undefined => {
    const target = registerExpression(range, operands[0]);
    return target ? new AssignmentNode(range, target, value) : undefined;
  };

  if (
    mnemonic === "start_generator" || mnemonic === "resume_generator" ||
    mnemonic === "complete_generator"
  ) {
    return null;
  }
  if (
    mnemonic === "jmp_true" &&
    precededBy(inst, context.instructions, "resume_generator")
  ) {
    return null;
  }

  if (mnemonic === "ret") {
    // SaveGenerator suspends by falling through to a Ret carrying the yielded
    // value. Its jump target is the point at which execution resumes. Once the
    // pair has been lifted to `yield`, retaining this VM-only Ret would turn
    // every yield into a source-level function return.
    if (precededBy(inst, context.instructions, "save_generator")) return null;
    if (hermesDispatchReturn(inst, context.instructions)) return null;
    return new ReturnNode(range, expr(0));
  }
  if (mnemonic === "throw") {
    return new ThrowNode(range, expr(0));
  }
  if (mnemonic === "jmp") {
    const target = jumpTarget(inst);
    return target === undefined ? undefined : new GotoNode(range, target);
  }
  const conditional = conditionalJump(inst, range, mnemonic, operands, context);
  if (conditional) return conditional;

  const source = inst.expr instanceof AssignExpression
    ? inst.expr.src
    : undefined;
  const literalOperand = (value: IRExpression | undefined, index: number) => {
    if (value instanceof NullishExpression) {
      return new NullishExpr(range, value.literalKind);
    }
    if (
      value instanceof ConstantExpression && value.constant.size === 0 &&
      value.constant.value === 0
    ) return new ConstExpr(range, 0);
    return expr(index);
  };
  if (mnemonic === "mov") return assign(literalOperand(source, 1));

  const binary = BINARY_OPS[mnemonic];
  if (binary) {
    if (source instanceof BinaryOpExpression && source.op === binary) {
      return assign(
        new BinaryExpr(
          range,
          binary,
          literalOperand(source.left, 1),
          literalOperand(source.right, 2),
        ),
      );
    }
    return assign(new BinaryExpr(range, binary, expr(1), expr(2)));
  }
  if (/^(?:add|sub|mul|divi|divu)_?32$/.test(mnemonic)) {
    return assign(call(range, `__${mnemonic.replace("_", "")}`, [
      expr(1),
      expr(2),
    ]));
  }
  const unary = UNARY_OPS[mnemonic];
  if (unary) return assign(new UnaryExpr(range, unary, expr(1)));

  if (mnemonic === "inc" || mnemonic === "dec") {
    return assign(
      new BinaryExpr(
        range,
        mnemonic === "inc" ? BinaryOperator.Add : BinaryOperator.Sub,
        expr(1),
        new ConstExpr(range, 1),
      ),
    );
  }

  const literal = literalExpression(range, mnemonic);
  if (literal) return assign(literal);

  if (/^load_const_(?:uint8|int|double)$/.test(mnemonic)) {
    return assign(expr(1));
  }
  if (mnemonic === "load_const_string") {
    return assign(operandExpression(range, operands[1], context, true));
  }
  if (mnemonic === "load_const_big_int") {
    return assign(call(range, "__bigint", [expr(1)]));
  }
  if (mnemonic === "load_param") {
    const slot = numericOperand(operands[1]);
    if (slot === 0) return assign(new VarRefExpr(range, "this"));
    const name = slot !== undefined && slot > 0
      ? context.parameterNames?.[slot - 1] || `param${slot - 1}`
      : "param";
    return assign(new VarRefExpr(range, name));
  }

  const wrapper = CALL_ONE[mnemonic];
  if (wrapper) return assign(call(range, wrapper, [expr(1)]));

  if (mnemonic === "create_this") {
    return assign(call(range, "new_this", [expr(1)]));
  }

  if (mnemonic === "select_object") {
    return assign(call(range, "select_object", [expr(1), expr(2)]));
  }
  if (mnemonic === "iterator_next") {
    return assign(call(range, "iterator_next", [expr(1), expr(2)]));
  }
  if (mnemonic === "iterator_close") {
    return new ExprStmtNode(
      range,
      call(
        range,
        "iterator_close",
        operands.slice(0, 2).map((_, i) => expr(i)),
      ),
    );
  }

  if (mnemonic === "new_object") return assign(call(range, "Object", []));
  if (mnemonic === "new_array") return assign(call(range, "Array", [expr(1)]));
  if (mnemonic === "new_object_with_buffer") {
    return assign(call(
      range,
      "__objectFromBuffer",
      operands.slice(1).map((_, i) => expr(i + 1)),
    ));
  }
  if (mnemonic === "new_array_with_buffer") {
    return assign(call(
      range,
      "__arrayFromBuffer",
      operands.slice(1).map((_, i) => expr(i + 1)),
    ));
  }
  if (mnemonic === "create_reg_exp") {
    return assign(call(
      range,
      "RegExp",
      operands.slice(1, 3).map((operand) =>
        operandExpression(range, operand, context, true)
      ),
    ));
  }

  if (mnemonic === "declare_global_var") {
    return new ExprStmtNode(
      range,
      call(range, "__declareGlobal", [
        operandExpression(range, operands[0], context, true),
      ]),
    );
  }
  if (mnemonic === "throw_if_has_restricted_global_property") {
    return new ExprStmtNode(
      range,
      call(range, "__throwIfRestrictedGlobal", [
        operandExpression(range, operands[0], context, true),
      ]),
    );
  }

  if (/^(?:try_)?get_by_id$/.test(mnemonic)) {
    const property = propertyAccess(range, expr(1), operands, context);
    return assign(
      mnemonic.startsWith("try_")
        ? call(range, "try_get", [property])
        : property,
    );
  }
  if (mnemonic === "get_by_val") {
    return assign(new ArrayAccessExpr(range, expr(1), expr(2)));
  }
  if (
    /^(?:try_)?put_by_id$/.test(mnemonic) ||
    /^put_(?:new_)?own(?:_ne)?_by_id$/.test(mnemonic)
  ) {
    const objectIndex = 0;
    const valueIndex = 1;
    const target = propertyAccess(range, expr(objectIndex), operands, context);
    return new AssignmentNode(range, target, expr(valueIndex));
  }
  if (/^put_(?:own_)?by_val$/.test(mnemonic)) {
    return new AssignmentNode(
      range,
      new ArrayAccessExpr(range, expr(0), expr(1)),
      expr(2),
    );
  }
  if (mnemonic === "put_own_getter_setter_by_val") {
    return new ExprStmtNode(
      range,
      call(range, "__defineGetterSetter", operands.map((_, i) => expr(i))),
    );
  }
  if (mnemonic === "put_own_by_index") {
    return new AssignmentNode(
      range,
      new ArrayAccessExpr(range, expr(0), expr(2)),
      expr(1),
    );
  }
  if (mnemonic === "del_by_val") {
    return assign(
      new UnaryExpr(
        range,
        UnaryOperator.Delete,
        new ArrayAccessExpr(range, expr(1), expr(2)),
      ),
    );
  }
  if (mnemonic === "del_by_id") {
    return assign(
      new UnaryExpr(
        range,
        UnaryOperator.Delete,
        propertyAccess(range, expr(1), operands, context),
      ),
    );
  }

  if (mnemonic === "get_arguments_length") {
    return assign(
      new MemberAccessExpr(
        range,
        new VarRefExpr(range, "arguments"),
        "length",
      ),
    );
  }
  if (mnemonic === "get_arguments_prop_by_val") {
    return assign(
      new ArrayAccessExpr(
        range,
        new VarRefExpr(range, "arguments"),
        expr(1),
      ),
    );
  }
  if (mnemonic === "reify_arguments") {
    return assign(new VarRefExpr(range, "arguments"));
  }

  if (mnemonic === "get_pname_list") {
    return new ExprStmtNode(
      range,
      call(
        range,
        "__getPropertyNames",
        operands.map((_, i) => expr(i)),
      ),
    );
  }
  if (mnemonic === "get_next_pname") {
    return new ExprStmtNode(
      range,
      call(
        range,
        "__getNextPropertyName",
        operands.map((_, i) => expr(i)),
      ),
    );
  }

  if (mnemonic === "create_environment") {
    return assign(call(range, "Object", []));
  }
  if (mnemonic === "create_inner_environment") {
    return assign(call(range, "Object.create", [expr(1)]));
  }
  if (mnemonic === "get_environment") {
    const slot = numericOperand(operands[1]) ?? 0;
    return assign(new VarRefExpr(range, `env${slot}`));
  }
  if (mnemonic === "load_from_environment") {
    return assign(new ArrayAccessExpr(range, expr(1), expr(2)));
  }
  if (/^store_(?:(?:np_)?to|n_pto)_environment$/.test(mnemonic)) {
    return new AssignmentNode(
      range,
      new ArrayAccessExpr(range, expr(0), expr(1)),
      expr(2),
    );
  }

  if (
    /^create_(?:async_)?(?:generator_)?closure$/.test(mnemonic) ||
    mnemonic === "create_generator"
  ) {
    const functionOperand = operands.find((operand) =>
      operand?.kind === "function_id"
    );
    const fn = operandExpression(range, functionOperand, context);
    const environment = operands[1]?.type === "reg" ? expr(1) : undefined;
    return assign(call(
      range,
      "__closure",
      environment ? [fn, environment] : [fn],
    ));
  }
  if (mnemonic === "get_builtin_closure") {
    const id = numericOperand(operands[1]) ?? 0;
    return assign(new VarRefExpr(range, `builtin_${id}`));
  }

  if (mnemonic === "catch") {
    return assign(new VarRefExpr(range, "__exception"));
  }
  if (mnemonic === "save_generator") {
    const suspensionReturn = context.instructions?.find((candidate) =>
      candidate.addr === inst.endAddr &&
      canonicalMnemonic(candidate) === "ret"
    );
    const returnOperand = suspensionReturn
      ? rawOperands(suspensionReturn)[0]
      : undefined;
    return new ExprStmtNode(
      range,
      call(
        range,
        context.isAsyncFunction ? "__await" : "__yield",
        returnOperand ? [operandExpression(range, returnOperand, context)] : [],
      ),
    );
  }
  const invocation = callInstruction(range, mnemonic, operands, context);
  if (invocation) return assign(invocation);

  if (/^load_?[iu](?:8|16|32)$/.test(mnemonic)) {
    return assign(call(range, mnemonic, [expr(1), expr(2)]));
  }
  if (/^store_?(?:8|16|32)$/.test(mnemonic)) {
    return new ExprStmtNode(
      range,
      call(range, mnemonic, [expr(0), expr(1), expr(2)]),
    );
  }

  if (mnemonic === "debugger") {
    return new ExprStmtNode(range, call(range, "__debugger", []));
  }
  if (mnemonic === "unreachable") {
    return new ExprStmtNode(range, call(range, "__unreachable", []));
  }
  if (mnemonic === "throw_if_empty" || mnemonic === "throw_if_undefined_inst") {
    return new ExprStmtNode(range, call(range, mnemonic, [expr(0)]));
  }

  return undefined;
}

function precededBy(
  inst: IRInstruction,
  instructions: readonly IRInstruction[] | undefined,
  mnemonic: string,
): boolean {
  return instructions?.some((candidate) =>
    candidate.endAddr === inst.addr && canonicalMnemonic(candidate) === mnemonic
  ) === true;
}

function hermesDispatchReturn(
  inst: IRInstruction,
  instructions: readonly IRInstruction[] | undefined,
): boolean {
  if (!instructions) return false;
  const completion = instructions.find((candidate) =>
    candidate.endAddr === inst.addr &&
    canonicalMnemonic(candidate) === "complete_generator"
  );
  if (!completion) return false;
  return instructions.some((candidate) =>
    canonicalMnemonic(candidate) === "jmp_true" &&
    candidate.jump === completion.addr &&
    precededBy(candidate, instructions, "resume_generator")
  );
}

function rawOperands(inst: IRInstruction): DecodedOperand[] {
  const operands = inst.opex?.operands;
  return Array.isArray(operands) ? operands : [];
}

function canonicalMnemonic(inst: IRInstruction): string {
  return (inst.mnemonic ?? "").toLowerCase()
    .replace(/_long_index$/, "")
    .replace(/_long$/, "")
    .replace(/_short$/, "")
    .replace(/_l$/, "")
    .replace(/_nlong$/, "_n")
    .replace(/_n_pto_environment$/, "_np_to_environment")
    .replace(/_n_eby_id$/, "_ne_by_id");
}

function registerExpression(
  range: Range,
  operand: DecodedOperand | undefined,
): VarRefExpr | undefined {
  return operand?.type === "reg" && typeof operand.value === "string"
    ? new VarRefExpr(range, operand.value)
    : undefined;
}

function numericOperand(
  operand: DecodedOperand | undefined,
): number | undefined {
  const value = Number(operand?.value);
  return Number.isFinite(value) ? value : undefined;
}

function operandExpression(
  range: Range,
  operand: DecodedOperand | undefined,
  context: HermesSemanticsContext,
  resolveString = false,
): ExprNode {
  if (!operand) return CallExpr.unknownValue(range, "missing Hermes operand");
  if (operand.type === "reg" && typeof operand.value === "string") {
    return new VarRefExpr(range, operand.value);
  }
  if (
    (resolveString || operand.kind === "string_id") &&
    typeof operand.address === "number"
  ) {
    const value = context.r2?.getStringAt?.(
      operand.address,
      stringByteLength(operand, context),
    )?.string;
    if (typeof value === "string") return new ConstExpr(range, value);
  }
  if (operand.kind === "function_id" && typeof operand.address === "number") {
    const name = functionName(
      context.r2?.getNameAt?.(operand.address),
      operand.address,
    );
    return new VarRefExpr(range, name);
  }
  if (typeof operand.value === "string") {
    return new VarRefExpr(range, operand.value);
  }
  const value = numericOperand(operand);
  return value === undefined
    ? CallExpr.unknownValue(range, "invalid Hermes operand")
    : new ConstExpr(range, value);
}

function literalExpression(
  range: Range,
  mnemonic: string,
): ExprNode | undefined {
  if (mnemonic === "load_const_null") return new NullishExpr(range, "null");
  if (mnemonic === "load_const_undefined") {
    return new NullishExpr(range, "undefined");
  }
  const names: Readonly<Record<string, string>> = {
    load_const_empty: "__empty",
    load_const_true: "true",
    load_const_false: "false",
    load_const_zero: "0",
    get_global_object: "globalThis",
    get_new_target: "new.target",
    load_this_ns: "this",
    load_this_n_s: "this",
  };
  const name = names[mnemonic];
  if (!name) return undefined;
  return name === "0" ? new ConstExpr(range, 0) : new VarRefExpr(range, name);
}

function propertyAccess(
  range: Range,
  object: ExprNode,
  operands: readonly DecodedOperand[],
  context: HermesSemanticsContext,
): ExprNode {
  const propertyOperand = [...operands].reverse().find((operand) =>
    operand?.kind === "string_id"
  );
  const resolved =
    propertyOperand && typeof propertyOperand.address === "number"
      ? context.r2?.getStringAt?.(
        propertyOperand.address,
        stringByteLength(propertyOperand, context),
      )?.string
      : undefined;
  if (resolved && isJavaScriptPropertyName(resolved)) {
    return new MemberAccessExpr(range, object, resolved);
  }
  const property = resolved !== undefined
    ? new ConstExpr(range, resolved)
    : operandExpression(range, propertyOperand, context);
  return new ArrayAccessExpr(range, object, property);
}

function stringByteLength(
  operand: DecodedOperand,
  context: HermesSemanticsContext,
): number | undefined {
  return typeof operand.byte_length === "number"
    ? operand.byte_length
    : context.stringByteLength;
}

function isJavaScriptPropertyName(name: string): boolean {
  return /^[$A-Z_a-z][$\w]*$/.test(name);
}

function functionName(
  name: string | null | undefined,
  address: number,
): string {
  const cleaned = stripR2SymbolPrefix(String(name || ""))
    .replace(/_0x[0-9a-f]+$/i, "");
  return cleaned || `function_${address.toString(16)}`;
}

function call(range: Range, func: string, args: ExprNode[]): CallExpr {
  return new CallExpr(range, func, args);
}

function callInstruction(
  range: Range,
  mnemonic: string,
  operands: readonly DecodedOperand[],
  context: HermesSemanticsContext,
): CallExpr | undefined {
  if (!/^(?:call[1-4]?|call_direct|call_builtin|construct)$/.test(mnemonic)) {
    return undefined;
  }

  const implicitThis = operands.find((operand) =>
    operand?.kind === "call_this"
  );
  const implicitArgs = operands
    .filter((operand) => operand?.kind === "call_arg")
    .sort((left, right) => Number(left.index) - Number(right.index));
  let callee: ExprNode;
  let args: ExprNode[];
  let receiver: ExprNode | undefined;

  if (mnemonic === "call_direct") {
    callee = operandExpression(range, operands[2], context);
    receiver = implicitThis
      ? operandExpression(range, implicitThis, context)
      : undefined;
    args = implicitArgs.map((operand) =>
      operandExpression(range, operand, context)
    );
  } else if (mnemonic === "call_builtin") {
    const id = numericOperand(operands[1]) ?? 0;
    callee = new VarRefExpr(range, `builtin_${id}`);
    receiver = implicitThis
      ? operandExpression(range, implicitThis, context)
      : undefined;
    args = implicitArgs.map((operand) =>
      operandExpression(range, operand, context)
    );
  } else {
    callee = operandExpression(range, operands[1], context);
    if (implicitThis) {
      receiver = operandExpression(range, implicitThis, context);
      args = implicitArgs.map((operand) =>
        operandExpression(range, operand, context)
      );
    } else {
      receiver = operands[2]
        ? operandExpression(range, operands[2], context)
        : undefined;
      args = operands.slice(3).map((operand) =>
        operandExpression(range, operand, context)
      );
    }
  }

  const invocation = call(range, callee.toString(), args);
  invocation.callee = callee;
  if (mnemonic === "construct") invocation.constructorCall = true;
  else invocation.receiver = receiver;
  return invocation;
}

function jumpTarget(inst: IRInstruction): number | undefined {
  const target = inst.jump;
  return Number.isFinite(target) ? target : undefined;
}

function conditionalJump(
  inst: IRInstruction,
  range: Range,
  mnemonic: string,
  operands: readonly DecodedOperand[],
  context: HermesSemanticsContext,
): IfNode | undefined {
  if (!mnemonic.startsWith("j")) return undefined;
  const target = jumpTarget(inst);
  if (target === undefined) return undefined;
  const registers = operands.filter((operand) => operand?.type === "reg");
  const reg = (index: number): ExprNode =>
    operandExpression(range, registers[index], context);
  let condition: ExprNode | undefined;
  if (mnemonic === "jmp_true") condition = reg(0);
  else if (mnemonic === "jmp_false") {
    condition = new UnaryExpr(range, UnaryOperator.LogicalNot, reg(0));
  } else if (mnemonic === "jmp_undefined") {
    condition = new BinaryExpr(
      range,
      BinaryOperator.StrictEq,
      reg(0),
      new NullishExpr(range, "undefined"),
    );
  } else {
    const key = mnemonic.replace(/^j_?/, "").replace(/_n$/, "");
    const comparisons: Readonly<Record<string, BinaryOperator>> = {
      less: BinaryOperator.Lt,
      not_less: BinaryOperator.Ge,
      less_equal: BinaryOperator.Le,
      not_less_equal: BinaryOperator.Gt,
      greater: BinaryOperator.Gt,
      not_greater: BinaryOperator.Le,
      greater_equal: BinaryOperator.Ge,
      not_greater_equal: BinaryOperator.Lt,
      equal: BinaryOperator.Eq,
      not_equal: BinaryOperator.Ne,
      strict_equal: BinaryOperator.StrictEq,
      strict_not_equal: BinaryOperator.StrictNe,
    };
    const op = comparisons[key];
    if (op) condition = new BinaryExpr(range, op, reg(0), reg(1));
  }
  if (!condition) return undefined;
  return new IfNode(
    range,
    condition,
    new BlockNode(range, [new GotoNode(range, target)]),
  );
}
