// Recover source expressions from the CIL evaluation stack.
//
// radare2 provides authoritative decoded operands, canonical metadata and
// stack deltas. Its ESIL models the evaluation stack as [sp], which is useful
// for emulation but intentionally loses field/array source syntax. This pass
// follows the verified CIL stack discipline across the CFG and attaches those
// decoded source facts to IR instructions before ordinary AST structuring.

import { signedImmediate } from "./SignedImmediate.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { IRBasicBlock, IRFunction, IRInstruction } from "../ir/IR.ts";
import { TypeInfo } from "../ir/IR.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  MemberAccessExpr,
  NullishExpr,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { containsCall, someAst } from "../ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { isComparisonOperator } from "../ast/Condition.ts";
import {
  csharpSourceType,
  managedReceiverSlots,
  parseCSharpMethodSignature,
} from "../semantics/CSharpTypes.ts";

interface FieldSignature {
  owner: string;
  name: string;
  type: string;
}

// The value and the address of a local have the same source spelling.
// Only a value read can supply the counter or expand its definition.
class LocalRef extends VarRefExpr {
  constructor(
    range: [number, number],
    readonly index: number,
    readonly byRef = false,
  ) {
    super(range, `l${index}`);
  }
}

type LocalStore = { addr: number; value: ExprNode };

function updatesLocal(value: ExprNode, index: number): boolean {
  while (value instanceof CastExpr) value = value.expr;
  if (!(value instanceof BinaryExpr)) return false;
  if (value.op !== BinaryOperator.Add && value.op !== BinaryOperator.Sub) {
    return false;
  }
  const readsLocal = (operand: ExprNode) => {
    while (operand instanceof CastExpr) operand = operand.expr;
    return operand instanceof LocalRef && !operand.byRef &&
      operand.index === index;
  };
  return readsLocal(value.left) ||
    value.op === BinaryOperator.Add && readsLocal(value.right);
}

export class CilStackRecovery {
  // Only previously decoded functions need a cleanup walk on the next run.
  private static readonly annotated = new WeakMap<
    IRFunction,
    ReturnNode | null
  >();
  static returnDiamond(fn: IRFunction) {
    return this.annotated.get(fn);
  }

  private resultType?: TypeInfo;
  private arguments: TypeInfo[] = [];
  constructor(private r2?: Radare2Interface) {}

  static clear(fn: IRFunction): void {
    if (!this.annotated.delete(fn)) return;
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        if (inst.stackLocalWrite === undefined) continue;
        delete inst.stackLocalWrite;
        delete inst.sourceCondition;
        delete inst.expandedCondition;
        delete inst.sourceStatement;
        delete inst.sourceSwitch;
        delete inst.sourceReturn;
        delete inst.sourceThrow;
        delete inst.sourceCall;
      }
    }
  }

  apply(fn: IRFunction): void {
    CilStackRecovery.clear(fn);
    const blocks = [...fn.basicBlocks.values()].sort((a, b) => a.addr - b.addr);
    // `ret`, `dup`, `pop`, `call` and the `b<cc>` branches are also native
    // mnemonics (arm64, x86, mips); only CIL-specific opcodes prove the
    // function is CIL before its stack is emulated.
    if (
      !blocks.some((block) => block.instructions.some(isCilSpecificInstruction))
    ) return;
    CilStackRecovery.annotated.set(fn, null);
    const method = parseCSharpMethodSignature(
      this.r2?.getCSharpMethodAt?.(fn.addr) ?? fn.name,
    );
    this.resultType = method
      ? managedTypeInfo(method.returnType)
      : fn.returnType;
    this.arguments = method
      ? [
        ...method.isInstance ? [managedTypeInfo(method.owner)] : [],
        ...method.parameters.map((p) => managedTypeInfo(p.type)),
      ]
      : [];
    const returned = new Map<IRBasicBlock, ExprNode>();
    for (const block of blocks) {
      for (const inst of block.instructions) inst.stackLocalWrite = null;
    }

    const incoming = new Map<IRBasicBlock, ExprNode[]>();
    const queue: IRBasicBlock[] = [fn.entryBlock || blocks[0]];
    incoming.set(fn.entryBlock || blocks[0], []);
    const visits = new Map<IRBasicBlock, number>();

    while (queue.length > 0) {
      const block = queue.shift()!;
      const count = (visits.get(block) || 0) + 1;
      visits.set(block, count);
      // Valid CIL has a fixed stack height at joins. Two visits are enough to
      // stabilize loop headers; further differences become named stack temps.
      if (count > 3) continue;
      const output = this.processBlock(block, [...(incoming.get(block) || [])]);
      if (
        blocks.length === 4 && output.length === 1 &&
        block.successors.size === 1
      ) returned.set(block, output[0]);
      else returned.delete(block);
      for (const successor of block.successors) {
        const previous = incoming.get(successor);
        const merged = previous
          ? this.mergeStacks(previous, output, successor.addr)
          : [...output];
        if (!previous || !sameStack(previous, merged)) {
          incoming.set(successor, merged);
          if (!queue.includes(successor)) queue.push(successor);
        }
      }
    }
    // A bare ret reached from two expression-only arms consumes the
    // selected stack value. Preserve lazy evaluation of the chosen arm.
    const head = fn.entryBlock, branch = head.instructions.at(-1);
    if (
      blocks.length !== 4 ||
      blocks.some((b) =>
        b.instructions.some((i) =>
          /^(?:pop|dup|volatile\.)$/.test(i.disasm ?? "")
        )
      ) || fn.exceptionHandlers.length || head.successors.size !== 2 ||
      branch?.jump === undefined || branch.fail === undefined ||
      !branch.sourceCondition ||
      !head.instructions.slice(0, -1).every((i) => i.sourceStatement === null)
    ) return;
    const yes = fn.basicBlocks.get(branch.jump),
      no = fn.basicBlocks.get(branch.fail);
    if (
      !yes || !no || yes === no || !head.successors.has(yes) ||
      !head.successors.has(no)
    ) return;
    const [join] = yes.successors;
    if (
      !join || !no.successors.has(join) || join.successors.size ||
      join.instructions.length !== 1 ||
      !join.instructions[0].isReturn() || !join.instructions[0].sourceReturn
    ) return;
    const arm = (b: IRBasicBlock) => {
      if (
        incoming.get(b)?.length !== 0 ||
        b.instructions.some((i, index) =>
          i.sourceStatement !== null &&
          !(index === b.instructions.length - 1 && i.jump === join.addr &&
            /^br(?:\.s)? /.test(i.disasm ?? ""))
        )
      ) return;
      return returned.get(b);
    };
    const left = arm(yes), right = arm(no);
    if (!left || !right) return;
    const range: [number, number] = [head.addr, join.endAddr];
    const expr = new ConditionalExpr(
      range,
      branch.sourceCondition,
      left,
      right,
    );
    if (
      !someAst(
        expr,
        (n) => n instanceof CallExpr && n.callKind === "unknown-value",
      )
    ) CilStackRecovery.annotated.set(fn, new ReturnNode(range, expr));
  }

  private processBlock(block: IRBasicBlock, stack: ExprNode[]): ExprNode[] {
    const localValues = new Map<number, LocalStore>();
    for (const inst of block.instructions) {
      this.processInstruction(inst, stack, localValues);
    }
    return stack;
  }

  private processInstruction(
    inst: IRInstruction,
    stack: ExprNode[],
    localValues: Map<number, LocalStore>,
  ): void {
    const range: [number, number] = [inst.addr, inst.endAddr];
    const disasm = inst.disasm?.trim();
    if (!disasm) return;
    // The normalized mnemonic loses punctuation in short forms like ldloc.0.
    const slot = disasm.match(
      /^(ldarga?|ldloca?|starg|stloc)(?:\.(\d+)|(?:\.s)?\s+(\d+))$/i,
    );
    if (slot) {
      const op = slot[1].toLowerCase();
      const index = Number(slot[2] ?? slot[3]);
      const ref = op.includes("arg")
        ? new VarRefExpr(range, "a" + index, this.arguments[index])
        : new LocalRef(range, index, op === "ldloca");
      if (op.startsWith("ld")) {
        stack.push(ref);
        inst.sourceStatement = null;
        return;
      }
      const value = popOrUnknown(stack, range);
      if (op === "stloc") {
        localValues.set(index, { addr: inst.addr, value });
        inst.stackLocalWrite = {
          index,
          selfUpdate: updatesLocal(value, index),
        };
      }
      inst.sourceStatement = new AssignmentNode(range, ref, value);
      return;
    }

    const mnemonic = disasm.split(/\s+/)[0].toLowerCase();
    const constant = cilConstant(disasm, range);
    if (constant) {
      stack.push(constant);
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "ldnull") {
      stack.push(new NullishExpr(range, "null", managedTypeInfo("object")));
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "ldstr") {
      const value = this.stringFor(inst, disasm);
      const literal = value === undefined
        ? CallExpr.unknownValue(
          range,
          "unresolved CIL string",
          ...inst.ptr === undefined ? [] : [new ConstExpr(range, inst.ptr)],
        )
        : new ConstExpr(range, value);
      literal.typeInfo = managedTypeInfo("string");
      stack.push(literal);
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "dup") {
      const value = popOrUnknown(stack, range);
      if (value instanceof CallExpr) {
        const temporary = new VarRefExpr(range, `stack${inst.addr}`);
        stack.push(temporary, temporary);
        inst.sourceStatement = new AssignmentNode(
          range,
          temporary,
          value,
        );
      } else {
        stack.push(value, value);
        inst.sourceStatement = null;
      }
      return;
    }
    if (mnemonic === "pop") {
      const discarded = stack.pop();
      if (discarded instanceof CallExpr) {
        inst.sourceStatement = new ExprStmtNode(range, discarded);
      } else {
        inst.sourceStatement = null;
      }
      return;
    }

    const binary = binaryOperator(mnemonic);
    if (binary) {
      const right = popOrUnknown(stack, range);
      const left = popOrUnknown(stack, range);
      const result = new BinaryExpr(range, binary, left, right);
      if (isComparisonOperator(binary)) {
        result.typeInfo = managedTypeInfo("bool");
      }
      stack.push(result);
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "neg" || mnemonic === "not") {
      stack.push(
        new UnaryExpr(
          range,
          mnemonic === "neg" ? UnaryOperator.Neg : UnaryOperator.BitwiseNot,
          popOrUnknown(stack, range),
        ),
      );
      inst.sourceStatement = null;
      return;
    }

    if (/^conv(?:\.ovf)?\./.test(mnemonic)) {
      const type = conversionType(mnemonic);
      stack.push(
        new CastExpr(range, managedTypeInfo(type), popOrUnknown(stack, range)),
      );
      inst.sourceStatement = null;
      return;
    }
    if (
      mnemonic === "box" || mnemonic === "unbox.any" ||
      mnemonic === "castclass"
    ) {
      const value = popOrUnknown(stack, range);
      const type = csharpSourceType(disasm.slice(disasm.indexOf(" ") + 1));
      stack.push(
        mnemonic === "box"
          ? value
          : new CastExpr(range, managedTypeInfo(type), value),
      );
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "isinst") {
      const type = csharpSourceType(disasm.slice(disasm.indexOf(" ") + 1));
      const value = popOrUnknown(stack, range);
      const check = new CallExpr(range, `__isinst:${type}`, [value]);
      check.typeInfo = managedTypeInfo("bool");
      stack.push(check);
      inst.sourceStatement = null;
      return;
    }

    if (
      mnemonic === "call" || mnemonic === "callvirt" ||
      mnemonic === "newobj"
    ) {
      this.processCall(inst, stack, localValues, range, disasm, mnemonic);
      return;
    }
    if (mnemonic === "newarr") {
      const element = csharpSourceType(disasm.slice(disasm.indexOf(" ") + 1));
      const allocation = new CallExpr(range, "__new_array", [
        popOrUnknown(stack, range),
      ]);
      allocation.allocationType = `${element}[]`;
      allocation.typeInfo = managedTypeInfo(`${element}[]`);
      stack.push(allocation);
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "ldtoken") {
      const token = new CallExpr(range, "__token:RuntimeFieldHandle", []);
      token.metadataToken = disasm.slice(disasm.indexOf(" ") + 1).trim();
      token.typeInfo = managedTypeInfo("System.RuntimeFieldHandle");
      stack.push(token);
      inst.sourceStatement = null;
      return;
    }

    const field = fieldSignature(disasm);
    if (field) {
      this.processField(inst, stack, range, mnemonic, field);
      return;
    }

    if (mnemonic === "ldlen") {
      stack.push(
        new MemberAccessExpr(
          range,
          popOrUnknown(stack, range),
          "Length",
          managedTypeInfo("int"),
        ),
      );
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic.startsWith("ldelem")) {
      const index = popOrUnknown(stack, range);
      const array = popOrUnknown(stack, range);
      stack.push(new ArrayAccessExpr(range, array, index));
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic.startsWith("stelem")) {
      const value = popOrUnknown(stack, range);
      const index = popOrUnknown(stack, range);
      const array = popOrUnknown(stack, range);
      inst.sourceStatement = new AssignmentNode(
        range,
        new ArrayAccessExpr(range, array, index),
        value,
      );
      return;
    }
    if (mnemonic === "ldind.i" || mnemonic.startsWith("ldind.")) {
      // ldloca/ldarga values are already source lvalues. For unresolved
      // pointers keep the explicit helper call visible in C#.
      const address = popOrUnknown(stack, range);
      stack.push(new CallExpr(range, "Load", [address]));
      inst.sourceStatement = null;
      return;
    }
    if (mnemonic === "stind.i" || mnemonic.startsWith("stind.")) {
      const value = popOrUnknown(stack, range);
      const address = popOrUnknown(stack, range);
      const store = new AssignmentNode(range, address, value);
      // Even when the managed lvalue is represented by a VarRef (an `aN`
      // ref/out argument or an address-taken local), this is an indirect
      // store and must not be treated as a removable write-only register.
      store.indirectStore = true;
      inst.sourceStatement = store;
      return;
    }

    if (
      mnemonic === "brtrue" || mnemonic === "brtrue.s" ||
      mnemonic === "brfalse" || mnemonic === "brfalse.s"
    ) {
      const rawValue = popOrUnknown(stack, range);
      const store = expandableLocalStore(rawValue, localValues);
      const op = mnemonic.startsWith("brfalse")
        ? BinaryOperator.Eq
        : BinaryOperator.Ne;
      const test = (value: ExprNode) => {
        const zero = value.typeInfo?.isPointer
          ? new NullishExpr(range, "null")
          : new ConstExpr(range, 0);
        return new BinaryExpr(range, op, value, zero);
      };
      const predicate = test(store?.value ?? rawValue);
      // Ordinary branches read the local when expanding it would repeat a
      // call. A loop can fold that call if it also removes the assignment.
      inst.sourceCondition = store && containsCall(store.value)
        ? test(rawValue)
        : predicate;
      inst.expandedCondition = store
        ? { predicate, producer: store.addr }
        : undefined;
      return;
    }
    const branch = branchOperator(mnemonic);
    if (branch) {
      const right = popOrUnknown(stack, range);
      const left = popOrUnknown(stack, range);
      inst.sourceCondition = new BinaryExpr(range, branch, left, right);
      return;
    }
    if (mnemonic === "switch") {
      inst.sourceSwitch = popOrUnknown(stack, range);
      return;
    }
    if (mnemonic === "ret") {
      const value = stack.pop();
      if (!value && this.resultType && this.resultType.name !== "void") {
        const missing = CallExpr.unknownValue(
          range,
          "missing CIL return operand",
        );
        missing.typeInfo = this.resultType;
        inst.sourceReturn = missing;
      } else {
        inst.sourceReturn = value ?? null;
      }
      return;
    }
    if (mnemonic === "throw") {
      inst.sourceThrow = popOrUnknown(stack, range);
      return;
    }

    // Prefixes and no-ops do not change the evaluation stack.
    if (
      mnemonic === "nop" || mnemonic === "break" ||
      mnemonic === "constrained." || mnemonic === "volatile." ||
      mnemonic === "readonly." || mnemonic === "tail."
    ) {
      inst.sourceStatement = null;
    }
  }

  private processCall(
    inst: IRInstruction,
    stack: ExprNode[],
    localValues: Map<number, LocalStore>,
    range: [number, number],
    disasm: string,
    mnemonic: string,
  ): void {
    // A later branch cannot move a stored expression across a call. The
    // call can read the local, update it by reference or have other effects.
    localValues.clear();
    const raw = disasm.slice(disasm.indexOf(" ") + 1).trim();
    const method = parseCSharpMethodSignature(raw);
    if (!method) {
      // Without a signature neither the pop count nor the result is known.
      // No previous argument is a reliable top-of-stack value after the call.
      stack.length = 0;
      return;
    }

    const consumed = method.parameters.length +
      managedReceiverSlots(method, mnemonic);
    const args = new Array<ExprNode>(consumed);
    for (let index = consumed - 1; index >= 0; index--) {
      args[index] = popOrUnknown(stack, range);
    }

    const call = new CallExpr(range, method.raw, args);
    call.callKind = mnemonic;
    call.typeInfo = managedTypeInfo(
      mnemonic === "newobj" ? method.owner : method.returnType,
    );
    if (mnemonic === "newobj") call.allocationType = method.owner;
    inst.sourceCall = call;
    inst.callTarget = method.raw;

    // Value-type constructors are emitted as ordinary `call .ctor` with a
    // managed local address as their receiver. In source that is a local
    // initialization, not a discarded allocation expression.
    if (
      mnemonic !== "newobj" && method.isConstructor &&
      args[0] instanceof LocalRef
    ) {
      const allocation = new CallExpr(range, method.raw, args.slice(1));
      allocation.callKind = "newobj";
      allocation.allocationType = method.owner;
      allocation.typeInfo = managedTypeInfo(method.owner);
      inst.sourceCall = allocation;
      inst.sourceStatement = new AssignmentNode(
        range,
        args[0],
        allocation,
      );
      return;
    }

    if (mnemonic === "newobj" || method.returnType !== "void") {
      stack.push(call);
      // The value is materialized by its consumer (stloc/stfld/ret/pop).
      // Keeping the producer as a standalone statement duplicates object
      // creation and other value-returning calls.
      inst.sourceStatement = null;
    }
  }

  private processField(
    inst: IRInstruction,
    stack: ExprNode[],
    range: [number, number],
    mnemonic: string,
    field: FieldSignature,
  ): void {
    const type = managedTypeInfo(field.type);
    const isStatic = mnemonic.includes("sfld");
    const isStore = mnemonic.startsWith("st");
    const value = isStore ? popOrUnknown(stack, range) : undefined;
    const object = isStatic
      ? new VarRefExpr(range, field.owner)
      : popOrUnknown(stack, range);
    if (isStatic && object instanceof VarRefExpr) object.typeReference = true;
    const member = new MemberAccessExpr(range, object, field.name, type);
    if (isStore) {
      inst.sourceStatement = new AssignmentNode(range, member, value!);
    } else {
      stack.push(member);
      inst.sourceStatement = null;
    }
  }

  private stringFor(inst: IRInstruction, disasm: string): string | undefined {
    // CIL's inline string operand is already decoded from the #US heap and
    // preserves the complete UTF-16 value.  A generic address lookup may
    // instead interpret that heap entry as a C string and stop at its first
    // zero byte, yielding only the first character.
    const quote = disasm.indexOf('"');
    if (quote >= 0) {
      try {
        return JSON.parse(disasm.slice(quote));
      } catch {
        return undefined;
      }
    }
    const ptr = inst.ptr;
    if (typeof ptr === "number") {
      const result = this.r2?.getStringAt?.(ptr);
      if (typeof result?.string === "string") return result.string;
    }
  }

  private mergeStacks(
    left: ExprNode[],
    right: ExprNode[],
    addr: number,
  ): ExprNode[] {
    if (left.length !== right.length) return [];
    return left.map((value, index) =>
      sameStackValue(value, right[index])
        ? value
        : new VarRefExpr([addr, addr], `stack${index}`)
    );
  }
}

function isCilSpecificInstruction(inst: IRInstruction): boolean {
  const disasm = inst.disasm?.trim() ?? "";
  return /^(?:ldarga?|starg|ldloca?|stloc|ldc\.|ldnull|ldstr|callvirt|newobj|newarr|ldfld|ldflda|stfld|ldsfld|ldsflda|stsfld|ldlen|ldelema?|stelem|ldind|stind|brtrue|brfalse)\b/i
    .test(disasm);
}

function popOrUnknown(
  stack: ExprNode[],
  range: [number, number],
): ExprNode {
  return stack.pop() ??
    CallExpr.unknownValue(range, "missing CIL stack operand");
}

function expandableLocalStore(
  value: ExprNode,
  locals: Map<number, LocalStore>,
): LocalStore | undefined {
  if (!(value instanceof LocalRef) || value.byRef) return;
  const definition = locals.get(value.index);
  // After l0 = l0 + 1 the condition reads the new value. Expanding its
  // definition would apply the increment again or drop the assignment.
  if (
    !definition ||
    someAst(
      definition.value,
      (node) => node instanceof LocalRef && node.index === value.index,
    )
  ) return;
  return definition;
}

function sameStackValue(a: ExprNode, b: ExprNode): boolean {
  if (a === b) return true;
  if (a instanceof LocalRef || b instanceof LocalRef) {
    return a instanceof LocalRef && b instanceof LocalRef &&
      a.index === b.index && a.byRef === b.byRef;
  }
  // Only compare the shapes constructed by this stack decoder. Printed
  // calls omit their handle, allocation type and invocation kind.
  if (a.kind !== b.kind || a.typeInfo?.name !== b.typeInfo?.name) return false;
  if (a instanceof NullishExpr && b instanceof NullishExpr) {
    return a.literalKind === b.literalKind;
  }
  if (a instanceof ConstExpr && b instanceof ConstExpr) {
    return Object.is(a.value, b.value) && a.literalKind === b.literalKind;
  }
  if (a instanceof VarRefExpr && b instanceof VarRefExpr) {
    return a.name === b.name && a.typeReference === b.typeReference;
  }
  if (a instanceof CallExpr && b instanceof CallExpr) {
    return a.func === b.func && a.callKind === b.callKind &&
      a.metadataToken === b.metadataToken &&
      a.allocationType === b.allocationType &&
      sameStack(a.args, b.args);
  }
  if (a instanceof BinaryExpr && b instanceof BinaryExpr) {
    return a.op === b.op && sameStackValue(a.left, b.left) &&
      sameStackValue(a.right, b.right);
  }
  if (a instanceof UnaryExpr && b instanceof UnaryExpr) {
    return a.op === b.op && sameStackValue(a.operand, b.operand);
  }
  if (a instanceof CastExpr && b instanceof CastExpr) {
    return sameStackValue(a.expr, b.expr);
  }
  if (a instanceof MemberAccessExpr && b instanceof MemberAccessExpr) {
    return a.member === b.member && sameStackValue(a.object, b.object);
  }
  return a instanceof ArrayAccessExpr && b instanceof ArrayAccessExpr &&
    sameStackValue(a.array, b.array) && sameStackValue(a.index, b.index);
}

function sameStack(left: ExprNode[], right: ExprNode[]): boolean {
  return left.length === right.length &&
    left.every((value, index) => sameStackValue(value, right[index]));
}

function cilConstant(
  disasm: string,
  range: [number, number],
): ExprNode | undefined {
  const short = disasm.match(/^ldc\.i4\.([0-8])$/i);
  if (short) return new ConstExpr(range, Number(short[1]));
  if (/^ldc\.i4\.m1$/i.test(disasm)) return new ConstExpr(range, -1);
  const integer = /^ldc\.(i4\.s|i4|i8)\b(.*)$/i.exec(disasm);
  if (integer) {
    const op = integer[1].toLowerCase();
    const bits = op === "i8" ? 64 : op === "i4.s" ? 8 : 32;
    const value = signedImmediate(integer[2].trim(), bits);
    const expr = value === undefined
      ? CallExpr.unknownValue(range, "invalid CIL integer")
      : new ConstExpr(range, value);
    expr.typeInfo = managedTypeInfo(bits === 64 ? "long" : "int");
    return expr;
  }
  const value = disasm.match(
    /^ldc\.(?:r4|r8)\s+(-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?))$/i,
  );
  if (!value) return undefined;
  const parsed = /^-?0x/i.test(value[1])
    ? Number.parseInt(value[1], 16)
    : Number(value[1]);
  return new ConstExpr(range, parsed);
}

function binaryOperator(mnemonic: string): BinaryOperator | undefined {
  const operators: Record<string, BinaryOperator> = {
    add: BinaryOperator.Add,
    "add.ovf": BinaryOperator.Add,
    "add.ovf.un": BinaryOperator.Add,
    sub: BinaryOperator.Sub,
    "sub.ovf": BinaryOperator.Sub,
    "sub.ovf.un": BinaryOperator.Sub,
    mul: BinaryOperator.Mul,
    "mul.ovf": BinaryOperator.Mul,
    "mul.ovf.un": BinaryOperator.Mul,
    div: BinaryOperator.SDiv,
    "div.un": BinaryOperator.Div,
    rem: BinaryOperator.SMod,
    "rem.un": BinaryOperator.Mod,
    and: BinaryOperator.And,
    or: BinaryOperator.Or,
    xor: BinaryOperator.Xor,
    shl: BinaryOperator.Shl,
    shr: BinaryOperator.Sar,
    "shr.un": BinaryOperator.Shr,
    ceq: BinaryOperator.Eq,
    cgt: BinaryOperator.Gt,
    "cgt.un": BinaryOperator.Gt,
    clt: BinaryOperator.Lt,
    "clt.un": BinaryOperator.Lt,
  };
  return operators[mnemonic];
}

function branchOperator(mnemonic: string): BinaryOperator | undefined {
  const name = mnemonic.replace(/\.s$/, "");
  const operators: Record<string, BinaryOperator> = {
    beq: BinaryOperator.Eq,
    "bne.un": BinaryOperator.Ne,
    bge: BinaryOperator.Ge,
    "bge.un": BinaryOperator.Ge,
    bgt: BinaryOperator.Gt,
    "bgt.un": BinaryOperator.Gt,
    ble: BinaryOperator.Le,
    "ble.un": BinaryOperator.Le,
    blt: BinaryOperator.Lt,
    "blt.un": BinaryOperator.Lt,
  };
  return operators[name];
}

function conversionType(mnemonic: string): string {
  const suffix = mnemonic.replace(/^conv(?:\.ovf)?\./, "").replace(/\.un$/, "");
  const types: Record<string, string> = {
    i1: "sbyte",
    u1: "byte",
    i2: "short",
    u2: "ushort",
    i4: "int",
    u4: "uint",
    i8: "long",
    u8: "ulong",
    i: "nint",
    u: "nuint",
    r4: "float",
    r8: "double",
    "r.un": "double",
  };
  return types[suffix] || "object";
}

function fieldSignature(disasm: string): FieldSignature | undefined {
  const match = disasm.match(/^(?:ld|st)s?flda?\s+(.+)$/i) ||
    disasm.match(/^(?:ld|st)s?fld\s+(.+)$/i);
  if (!match) return undefined;
  const raw = match[1];
  const colon = raw.lastIndexOf(":");
  const dot = colon >= 0 ? raw.lastIndexOf(".", colon) : -1;
  if (colon < 1 || dot < 1) return undefined;
  return {
    owner: csharpSourceType(raw.slice(0, dot)),
    name: raw.slice(dot + 1, colon),
    type: csharpSourceType(raw.slice(colon + 1)),
  };
}

function managedTypeInfo(type: string): TypeInfo {
  const name = csharpSourceType(type);
  const bits: Record<string, number> = {
    bool: 1,
    sbyte: 8,
    byte: 8,
    char: 16,
    short: 16,
    ushort: 16,
    int: 32,
    uint: 32,
    float: 32,
    long: 64,
    ulong: 64,
    double: 64,
    nint: 64,
    nuint: 64,
    void: 0,
  };
  const size = bits[name] ?? 64;
  const reference = !(name in bits);
  return new TypeInfo(name, size, reference);
}
