// Recover source expressions from the CIL evaluation stack.
//
// radare2 provides authoritative decoded operands, canonical metadata and
// stack deltas. Its ESIL models the evaluation stack as [sp], which is useful
// for emulation but intentionally loses field/array source syntax. This pass
// follows the verified CIL stack discipline across the CFG and attaches those
// decoded source facts to IR instructions before ordinary AST structuring.

import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { IRBasicBlock, IRFunction, IRInstruction } from "../ir/IR.ts";
import { TypeInfo } from "../ir/IR.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  MemberAccessExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import {
  csharpSourceType,
  parseCSharpMethodSignature,
} from "../semantics/CSharpTypes.ts";

interface FieldSignature {
  owner: string;
  name: string;
  type: string;
}

export class CilStackRecovery {
  constructor(private r2?: Radare2Interface) {}

  apply(fn: IRFunction): void {
    const blocks = [...fn.basicBlocks.values()].sort((a, b) => a.addr - b.addr);
    if (!blocks.some((block) => block.instructions.some(isCilInstruction))) {
      return;
    }

    for (const block of blocks) {
      for (const inst of block.instructions) {
        (inst as any).cilInstruction = true;
        this.clearFacts(inst);
      }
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
  }

  private processBlock(block: IRBasicBlock, stack: ExprNode[]): ExprNode[] {
    const localValues = new Map<number, ExprNode>();
    for (const inst of block.instructions) {
      this.processInstruction(inst, stack, localValues);
    }
    return stack;
  }

  private processInstruction(
    inst: IRInstruction,
    stack: ExprNode[],
    localValues: Map<number, ExprNode>,
  ): void {
    const range: [number, number] = [inst.addr, inst.endAddr];
    const disasm = String((inst as any).disasm || "").trim();
    // DisassemblyParser's architecture-neutral mnemonic removes punctuation
    // (`brfalse.s` -> `brfalses`, `conv.i4` -> `convi4`). CIL suffixes carry
    // semantics, so always take the exact decoded opcode here.
    const mnemonic = disasm.split(/\s+/)[0].toLowerCase();
    if (!disasm) return;

    const arg = indexOperand(disasm, "ldarg");
    if (arg !== undefined) {
      stack.push(new VarRefExpr(range, `a${arg}`));
      (inst as any).cilSkip = true;
      return;
    }
    const argAddress = indexOperand(disasm, "ldarga");
    if (argAddress !== undefined) {
      stack.push(new VarRefExpr(range, `a${argAddress}`));
      (inst as any).cilSkip = true;
      return;
    }
    const storeArg = indexOperand(disasm, "starg");
    if (storeArg !== undefined) {
      (inst as any).cilStatement = new AssignmentNode(
        range,
        new VarRefExpr(range, `a${storeArg}`),
        popOrUnknown(stack, range),
      );
      return;
    }

    const local = indexOperand(disasm, "ldloc");
    if (local !== undefined) {
      stack.push(new VarRefExpr(range, `l${local}`));
      (inst as any).cilSkip = true;
      return;
    }
    const localAddress = indexOperand(disasm, "ldloca");
    if (localAddress !== undefined) {
      stack.push(new VarRefExpr(range, `l${localAddress}`));
      (inst as any).cilSkip = true;
      return;
    }
    const storeLocal = indexOperand(disasm, "stloc");
    if (storeLocal !== undefined) {
      const value = popOrUnknown(stack, range);
      (value as any).cilLocalDefinitionAddr = inst.addr;
      localValues.set(storeLocal, value);
      (inst as any).cilStatement = new AssignmentNode(
        range,
        new VarRefExpr(range, `l${storeLocal}`),
        value,
      );
      return;
    }

    const constant = cilConstant(disasm, range);
    if (constant) {
      stack.push(constant);
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic === "ldnull") {
      const value = new ConstExpr(range, 0, managedTypeInfo("object"));
      (value as any).cilNull = true;
      stack.push(value);
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic === "ldstr") {
      const value = this.stringFor(inst, disasm);
      stack.push(new ConstExpr(range, value, managedTypeInfo("string")));
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic === "dup") {
      const value = stack[stack.length - 1] || unknown(range);
      if (value instanceof CallExpr) {
        const temporary = new VarRefExpr(range, `stack${inst.addr}`);
        stack[stack.length - 1] = temporary;
        stack.push(temporary);
        (inst as any).cilStatement = new AssignmentNode(
          range,
          temporary,
          value,
        );
      } else {
        stack.push(value);
        (inst as any).cilSkip = true;
      }
      return;
    }
    if (mnemonic === "pop") {
      const discarded = stack.pop();
      if (discarded instanceof CallExpr) {
        (inst as any).cilStatement = new ExprStmtNode(range, discarded);
      } else {
        (inst as any).cilSkip = true;
      }
      return;
    }

    const binary = binaryOperator(mnemonic);
    if (binary) {
      const right = popOrUnknown(stack, range);
      const left = popOrUnknown(stack, range);
      const result = new BinaryExpr(range, binary, left, right);
      if (isComparison(binary)) result.typeInfo = managedTypeInfo("bool");
      stack.push(result);
      (inst as any).cilSkip = true;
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
      (inst as any).cilSkip = true;
      return;
    }

    if (/^conv(?:\.ovf)?\./.test(mnemonic)) {
      const type = conversionType(mnemonic);
      stack.push(
        new CastExpr(range, { name: type } as any, popOrUnknown(stack, range)),
      );
      (inst as any).cilSkip = true;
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
          : new CastExpr(range, { name: type } as any, value),
      );
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic === "isinst") {
      const type = csharpSourceType(disasm.slice(disasm.indexOf(" ") + 1));
      const value = popOrUnknown(stack, range);
      const check = new CallExpr(range, `__isinst:${type}`, [value]);
      check.typeInfo = managedTypeInfo("bool");
      stack.push(check);
      (inst as any).cilSkip = true;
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
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic === "ldtoken") {
      const token = new CallExpr(range, "__token:RuntimeFieldHandle", []);
      (token as any).cilToken = disasm.slice(disasm.indexOf(" ") + 1).trim();
      token.typeInfo = managedTypeInfo("System.RuntimeFieldHandle");
      stack.push(token);
      (inst as any).cilSkip = true;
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
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic.startsWith("ldelem")) {
      const index = popOrUnknown(stack, range);
      const array = popOrUnknown(stack, range);
      stack.push(new ArrayAccessExpr(range, array, index));
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic.startsWith("stelem")) {
      const value = popOrUnknown(stack, range);
      const index = popOrUnknown(stack, range);
      const array = popOrUnknown(stack, range);
      (inst as any).cilStatement = new AssignmentNode(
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
      (inst as any).cilSkip = true;
      return;
    }
    if (mnemonic === "stind.i" || mnemonic.startsWith("stind.")) {
      const value = popOrUnknown(stack, range);
      const address = popOrUnknown(stack, range);
      const store = new AssignmentNode(range, address, value);
      // Even when the managed lvalue is represented by a VarRef (an `aN`
      // ref/out argument or an address-taken local), this is an indirect
      // store and must not be treated as a removable write-only register.
      (store as any).cilIndirectStore = true;
      (inst as any).cilStatement = store;
      return;
    }

    if (
      mnemonic === "brtrue" || mnemonic === "brtrue.s" ||
      mnemonic === "brfalse" || mnemonic === "brfalse.s"
    ) {
      const rawValue = popOrUnknown(stack, range);
      const expandedValue = expandedLocalValue(rawValue, localValues);
      const value = containsCall(expandedValue) ? rawValue : expandedValue;
      (inst as any).cilCondition = new BinaryExpr(
        range,
        mnemonic.startsWith("brfalse") ? BinaryOperator.Eq : BinaryOperator.Ne,
        value,
        new ConstExpr(range, 0),
      );
      (inst as any).cilExpandedCondition = new BinaryExpr(
        range,
        mnemonic.startsWith("brfalse") ? BinaryOperator.Eq : BinaryOperator.Ne,
        expandedValue,
        new ConstExpr(range, 0),
      );
      (inst as any).cilConditionProducerAddr = (expandedValue as any)
        .cilLocalDefinitionAddr;
      return;
    }
    const branch = branchOperator(mnemonic);
    if (branch) {
      const right = popOrUnknown(stack, range);
      const left = popOrUnknown(stack, range);
      (inst as any).cilCondition = new BinaryExpr(range, branch, left, right);
      return;
    }
    if (mnemonic === "switch") {
      (inst as any).cilSwitchExpression = popOrUnknown(stack, range);
      return;
    }
    if (mnemonic === "ret") {
      (inst as any).cilReturn = true;
      if (stack.length > 0) (inst as any).cilReturnValue = stack.pop();
      return;
    }
    if (mnemonic === "throw") {
      (inst as any).cilThrownValue = popOrUnknown(stack, range);
      return;
    }

    // Prefixes and no-ops do not change the evaluation stack.
    if (
      mnemonic === "nop" || mnemonic === "break" ||
      mnemonic === "constrained." || mnemonic === "volatile." ||
      mnemonic === "readonly." || mnemonic === "tail."
    ) {
      (inst as any).cilSkip = true;
    }
  }

  private processCall(
    inst: IRInstruction,
    stack: ExprNode[],
    localValues: Map<number, ExprNode>,
    range: [number, number],
    disasm: string,
    mnemonic: string,
  ): void {
    const raw = disasm.slice(disasm.indexOf(" ") + 1).trim();
    const method = parseCSharpMethodSignature(raw);
    if (!method) return;

    const consumed = method.parameters.length +
      (method.isInstance && mnemonic !== "newobj" ? 1 : 0);
    const args = new Array<ExprNode>(consumed);
    for (let index = consumed - 1; index >= 0; index--) {
      args[index] = popOrUnknown(stack, range);
    }

    const parameterOffset = method.isInstance && mnemonic !== "newobj" ? 1 : 0;
    method.parameters.forEach((parameter, index) => {
      if (!parameter.byRef) return;
      const argument = args[index + parameterOffset];
      if (!(argument instanceof VarRefExpr)) return;
      const local = argument.name.match(/^l(\d+)$/);
      if (local) localValues.delete(Number(local[1]));
    });

    const call = new CallExpr(range, method.raw, args);
    call.callKind = mnemonic;
    call.typeInfo = managedTypeInfo(
      mnemonic === "newobj" ? method.owner : method.returnType,
    );
    if (mnemonic === "newobj") call.allocationType = method.owner;
    (inst as any).cilCallArgs = args;
    (inst as any).cilCallExpression = call;
    (inst as any).callTarget = method.raw;

    // Value-type constructors are emitted as ordinary `call .ctor` with a
    // managed local address as their receiver. In source that is a local
    // initialization, not a discarded allocation expression.
    if (
      mnemonic !== "newobj" && method.isConstructor &&
      args[0] instanceof VarRefExpr && /^l\d+$/.test(args[0].name)
    ) {
      const allocation = new CallExpr(range, method.raw, args.slice(1));
      allocation.callKind = "newobj";
      allocation.allocationType = method.owner;
      allocation.typeInfo = managedTypeInfo(method.owner);
      (allocation as any).csharpType = method.owner;
      (inst as any).cilCallArgs = args.slice(1);
      (inst as any).cilCallExpression = allocation;
      (inst as any).cilStatement = new AssignmentNode(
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
      (inst as any).cilSkip = true;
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
    if (isStatic) (object as any).csharpTypeReference = true;
    const member = new MemberAccessExpr(range, object, field.name, type);
    if (isStore) {
      (inst as any).cilStatement = new AssignmentNode(range, member, value!);
    } else {
      stack.push(member);
      (inst as any).cilSkip = true;
    }
  }

  private stringFor(inst: IRInstruction, disasm: string): string {
    // CIL's inline string operand is already decoded from the #US heap and
    // preserves the complete UTF-16 value.  A generic address lookup may
    // instead interpret that heap entry as a C string and stop at its first
    // zero byte, yielding only the first character.
    const quote = disasm.indexOf('"');
    if (quote >= 0) {
      try {
        return JSON.parse(disasm.slice(quote));
      } catch (_e) {
        return disasm.slice(quote + 1, -1);
      }
    }
    const ptr = (inst as any).ptr;
    if (typeof ptr === "number") {
      const result = (this.r2 as any)?.getStringAt?.(ptr);
      if (typeof result?.string === "string") return result.string;
    }
    return "";
  }

  private mergeStacks(
    left: ExprNode[],
    right: ExprNode[],
    addr: number,
  ): ExprNode[] {
    if (left.length !== right.length) return [];
    return left.map((value, index) =>
      value.toString() === right[index].toString()
        ? value
        : new VarRefExpr([addr, addr], `stack${index}`)
    );
  }

  private clearFacts(inst: IRInstruction): void {
    for (
      const key of [
        "cilSkip",
        "cilStatement",
        "cilCondition",
        "cilExpandedCondition",
        "cilConditionProducerAddr",
        "cilSwitchExpression",
        "cilReturn",
        "cilReturnValue",
        "cilThrownValue",
        "cilCallArgs",
        "cilCallExpression",
      ]
    ) delete (inst as any)[key];
  }
}

function isCilInstruction(inst: IRInstruction): boolean {
  const disasm = String((inst as any).disasm || "");
  return /^(?:ldarg|starg|ldloc|stloc|ldc\.|ldnull|ldstr|dup|pop|call(?:virt)?|newobj|newarr|ldfld|ldflda|stfld|ldsfld|ldsflda|stsfld|ldlen|ldelem|stelem|ldind|stind|brtrue|brfalse|beq|bne|bge|bgt|ble|blt|switch|ret|throw)\b/i
    .test(disasm);
}

function popOrUnknown(
  stack: ExprNode[],
  range: [number, number],
): ExprNode {
  return stack.pop() || unknown(range);
}

function unknown(range: [number, number]): VarRefExpr {
  return new VarRefExpr(range, "unknown");
}

function expandedLocalValue(
  value: ExprNode,
  locals: Map<number, ExprNode>,
): ExprNode {
  if (!(value instanceof VarRefExpr)) return value;
  const match = value.name.match(/^l(\d+)$/);
  if (!match) return value;
  return locals.get(Number(match[1])) ?? value;
}

function containsCall(node: ExprNode): boolean {
  if (node instanceof CallExpr) return true;
  for (const [key, value] of Object.entries(node as any)) {
    if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
      continue;
    }
    if (Array.isArray(value)) {
      if (value.some((item) => item && containsCall(item))) return true;
    } else if (
      value && typeof value === "object" && containsCall(value as ExprNode)
    ) {
      return true;
    }
  }
  return false;
}

function sameStack(left: ExprNode[], right: ExprNode[]): boolean {
  return left.length === right.length &&
    left.every((value, index) => value.toString() === right[index].toString());
}

function indexOperand(disasm: string, opcode: string): number | undefined {
  const escaped = opcode.replace(".", "\\.");
  const match = disasm.match(
    new RegExp(`^${escaped}(?:\\.(\\d+)|(?:\\.s)?\\s+(\\d+))$`, "i"),
  );
  return match ? Number(match[1] ?? match[2]) : undefined;
}

function cilConstant(
  disasm: string,
  range: [number, number],
): ConstExpr | undefined {
  const short = disasm.match(/^ldc\.i4\.([0-8])$/i);
  if (short) return new ConstExpr(range, Number(short[1]));
  if (/^ldc\.i4\.m1$/i.test(disasm)) return new ConstExpr(range, -1);
  const value = disasm.match(
    /^ldc\.(?:i4(?:\.s)?|i8|r4|r8)\s+(-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?))$/i,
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

function isComparison(operator: BinaryOperator): boolean {
  return [
    BinaryOperator.Eq,
    BinaryOperator.Ne,
    BinaryOperator.Lt,
    BinaryOperator.Le,
    BinaryOperator.Gt,
    BinaryOperator.Ge,
  ].includes(operator);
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
