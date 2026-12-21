import {
  AbiProjectionExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  TupleAssignmentNode,
  TupleExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  replaceVariableReads,
  rewriteExpressions,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
import { PrologueEpilogueFilter } from "../structurer/PrologueEpilogueFilter.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  SourceValueExpression,
  temporaryRegisters,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";
import { BinaryOperator, binaryOps, unaryOps } from "../ir/IRTypes.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import {
  holdsEntryRegister,
  ReachingDefsPass,
  type Snapshot,
} from "../passes/ReachingDefsPass.ts";
import { ExprMapper } from "../structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../structurer/StackSlot.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { GoSignature, GoType } from "./GoMetadata.ts";
import {
  goAggregate,
  goHasAggregate,
  goIsAggregate,
  goRegisterLayout,
  goSlots,
  goTypeInfo,
  goValueWords,
} from "./GoABI.ts";
import { goRuntimePrototype } from "./Go.ts";
import { goSymbolName } from "./GoTypes.ts";
import { GoStackMemory, memoryBytes, splitGoCopies } from "./GoMemory.ts";

type CallPlan =
  & {
    inst: IRInstruction;
    values: VarRefExpr[];
  }
  & (
    | { kind: "box"; box: GoType }
    | { kind: "call"; signature: GoSignature; call: CallExpr }
  );

/** Establish source values before structuring can erase secondary result registers. */
export function recoverGoValues(
  fn: IRFunction,
  r2: Radare2Interface,
  arch: ArchModel,
): void {
  if (!r2.getGoFunctionAt?.(fn.addr)) return;
  const registers = arch.declaredArgumentRegisters();
  if (!registers.length || arch.stackSlotSize() !== 8) return;
  if (fn.goSignature) {
    const reserved = new Set([
      ...fn.locals.map((v) => v.name),
      ...fn.args.map((p) => p.name),
      ...fn.goSignature.parameters.map((p) => p.name),
    ]);
    fn.goSignature = {
      ...fn.goSignature,
      parameters: fn.goSignature.parameters.map((p) => {
        if (
          !arch.isRegister(p.name) && !fn.locals.some((v) => v.name === p.name)
        ) return p;
        let name = p.name + "_";
        while (reserved.has(name) || arch.isRegister(name)) name += "_";
        reserved.add(name);
        return { ...p, name };
      }),
    };
  }
  splitGoCopies(fn);
  arch.setTemporaryRegisters(temporaryRegisters(fn));
  let snapshots = new ReachingDefsPass(arch).analyze(fn);
  const instructions = [...fn.basicBlocks.values()].flatMap((b) =>
    b.instructions
  );
  const mapper = new ExprMapper({
    r2,
    arch,
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    currentFunctionParams: fn.args,
    getArgRegisters: () => registers,
  });
  mapper.suppressStringLiteral = true;
  const plans: CallPlan[] = [];
  const local = (
    inst: IRInstruction,
    type: GoType,
    prefix = "result",
  ) => {
    const stem = prefix === "boxed" ? "value" : prefix;
    let suffix = 1, name = stem;
    while (
      fn.locals.some((v) => v.name === name) ||
      fn.args.some((p) => p.name === name) ||
      fn.goSignature?.parameters.some((p) => p.name === name)
    ) name = stem + ++suffix;
    fn.locals.push({
      name,
      type: goTypeInfo(type),
      synthetic: true,
      sourceValue: true,
    });
    return new VarRefExpr([inst.addr, inst.endAddr], name, goTypeInfo(type));
  };
  const regValue = (
    snapshot: Snapshot | undefined,
    name: string,
  ): IRExpression | undefined =>
    snapshot?.regs.get(arch.canonicalRegister(name) ?? name) ?? undefined;
  for (const inst of instructions) {
    if (!inst.isCall() || inst.sourceStatement) continue;
    const addr = inst.callTargetAddr;
    const name = goSymbolName(
      inst.callTarget ??
        (addr === undefined ? undefined : r2.getGoFunctionAt?.(addr)?.name) ??
        "",
    );
    let plan: CallPlan | undefined;
    if (/^runtime\.convT(?:noptr)?$/.test(name)) {
      const type = regValue(snapshots.get(inst.addr), registers[0]);
      const box = type instanceof ConstantExpression
        ? r2.getGoTypeAt?.(Number(type.constant.value))
        : undefined;
      if (box && goSlots(box)) {
        plan = { kind: "box", inst, box, values: [local(inst, box, "boxed")] };
      }
    } else if (!goRuntimePrototype(name)) {
      const signature = addr === undefined
        ? undefined
        : r2.getGoSignature?.(addr);
      if (
        signature && goRegisterLayout(signature, registers.length) &&
        goHasAggregate(signature)
      ) {
        const call = new CallExpr(
          [inst.addr, inst.endAddr],
          signature.name,
          [],
          signature.results.length === 1
            ? goTypeInfo(signature.results[0])
            : undefined,
        );
        plan = {
          kind: "call",
          inst,
          signature,
          call,
          values: signature.results.map((t) =>
            local(inst, t, t.name === "error" ? "err" : "result")
          ),
        };
      }
    }
    if (!plan) continue;
    plans.push(plan);
    inst.sourceResultNames = plan.values.map((value) => value.name);
    const words = plan.kind === "box"
      ? [
        new AbiProjectionExpr(
          [inst.addr, inst.endAddr],
          plan.values[0],
          0,
          plan.box.name,
          TypeInfo.integer(64, false),
          "box",
        ),
      ]
      : plan.signature.results.flatMap((t, i) =>
        goValueWords(plan.values[i], t)
      );
    inst.exprs = words.map((value, i) =>
      new AssignExpression(
        new RegisterExpression(new IRRegister(registers[i], 64)),
        new SourceValueExpression(value, inst.sourceResultNames),
      )
    );
    inst.expr = inst.exprs.at(-1);
    const bridges = words.map((value, i) =>
      new AssignmentNode(
        [inst.addr, inst.endAddr],
        new VarRefExpr(
          [inst.addr, inst.endAddr],
          registers[i],
          TypeInfo.integer(64, false),
        ),
        value,
      )
    );
    const produced = plan.kind === "box"
      ? new AssignmentNode(
        [inst.addr, inst.endAddr],
        plan.values[0],
        new MemExpr(
          [inst.addr, inst.endAddr],
          new VarRefExpr([inst.addr, inst.endAddr], registers[1]),
          goTypeInfo(plan.box),
        ),
      )
      : plan.values.length > 1
      ? new TupleAssignmentNode(
        [inst.addr, inst.endAddr],
        plan.values,
        plan.call,
      )
      : plan.values.length === 1
      ? new AssignmentNode(
        [inst.addr, inst.endAddr],
        plan.values[0],
        plan.call,
      )
      : new ExprStmtNode([inst.addr, inst.endAddr], plan.call);
    inst.sourceStatement = new BlockNode([inst.addr, inst.endAddr], [
      produced,
      ...bridges,
    ]);
  }
  snapshots = new ReachingDefsPass(arch).analyze(fn);
  fn.sourceRegisters = new Map(
    [...snapshots].map((
      [at, snapshot],
    ) => [
      at,
      new Map(
        [...snapshot.regs].filter((
          entry,
        ): entry is [string, SourceValueExpression] =>
          entry[1] instanceof SourceValueExpression
        ).map(([name, value]) => [name, value.value]),
      ),
    ]),
  );

  const entryWords = new Map<string, ExprNode>();
  if (fn.goSignature) {
    let index = 0;
    for (const param of fn.goSignature.parameters) {
      for (
        const word of goValueWords(
          new VarRefExpr([0, 0], param.name, goTypeInfo(param.type)),
          param.type,
        )
      ) entryWords.set(registers[index++], word);
    }
  }
  const memory = new GoStackMemory(fn, snapshots, arch);
  const map = (
    expr: IRExpression,
    inst: IRInstruction,
    depth = 0,
    stores?: Set<IRInstruction>,
  ): ExprNode => {
    const range: [number, number] = [inst.addr, inst.endAddr];
    if (depth > 30) return mapper.mapExpr(expr);
    if (expr instanceof SourceValueExpression) return expr.value;
    if (expr instanceof ConstantExpression) {
      return new ConstExpr(
        range,
        Number.isSafeInteger(Number(expr.constant.value))
          ? Number(expr.constant.value)
          : expr.constant.value,
        expr.constant.typeInfo,
      );
    }
    if (expr instanceof RegisterExpression) {
      const name = arch.canonicalRegister(expr.register.name) ??
        expr.register.name;
      const snapshot = snapshots.get(inst.addr);
      if (
        expr.register.entry ||
        holdsEntryRegister(snapshot?.regs, name, arch)
      ) {
        const source = entryWords.get(name);
        if (source) return source;
      }
      return mapper.mapExpr(expr);
    }
    if (expr instanceof BinaryOpExpression) {
      const op = binaryOps.get(expr.op);
      if (op) {
        return new BinaryExpr(
          range,
          op,
          map(expr.left, inst, depth + 1, stores),
          map(expr.right, inst, depth + 1, stores),
        );
      }
    }
    if (expr instanceof UnaryOpExpression) {
      const op = unaryOps.get(expr.op);
      if (op) {
        return new UnaryExpr(
          range,
          op,
          map(expr.operand, inst, depth + 1, stores),
        );
      }
    }
    if (
      expr instanceof MemoryExpression && expr.memref.base && !expr.memref.index
    ) {
      const mem = expr.memref;
      const origin = instructions.find((i) => i.addr === mem.base?.readAt) ??
        inst;
      const location = memory.baseAddress(mem.base!, origin);
      const found = location &&
        memory.read(
          {
            ...location,
            offset: location.offset + Number(mem.offset ?? 0),
          },
          origin,
          memoryBytes(mem),
        );
      if (found && !sameIRValue(found.value, expr)) {
        if (found.store) stores?.add(found.store);
        return map(found.value, found.at, depth + 1, stores);
      }
    }
    if (expr instanceof ConversionExpression && expr.operation === "signext") {
      return map(expr.value, inst, depth + 1, stores);
    }
    mapper.updateContext({ currentInstruction: inst });
    return mapper.mapExpr(expr);
  };
  const read = (register: string, inst: IRInstruction): ExprNode => {
    const expr = regValue(snapshots.get(inst.addr), register);
    return map(
      expr ?? new RegisterExpression(new IRRegister(register, 64)),
      inst,
    );
  };
  for (const plan of plans) {
    const { inst } = plan;
    const produced = (inst.sourceStatement as BlockNode).statements[0];
    if (plan.kind === "box") {
      const { box } = plan;
      const pointer = regValue(snapshots.get(inst.addr), registers[1]);
      (produced as AssignmentNode).value = new MemExpr(
        [inst.addr, inst.endAddr],
        pointer ? map(pointer, inst) : new VarRefExpr([0, 0], registers[1]),
        goTypeInfo(box),
      );
      const base = pointer && memory.address(pointer, inst);
      if (base) {
        const consumedStores = new Set<IRInstruction>();
        const words = goSlots(box)!.map((slot) => {
          const found = memory.read(
            {
              ...base,
              offset: base.offset + slot.offset,
            },
            inst,
            slot.type.size,
          );
          if (found?.store) consumedStores.add(found.store);
          return found
            ? map(found.value, found.at, 0, consumedStores)
            : new MemExpr(
              [inst.addr, inst.endAddr],
              new BinaryExpr(
                [inst.addr, inst.endAddr],
                BinaryOperator.Add,
                new VarRefExpr([0, 0], base.base),
                new ConstExpr([0, 0], base.offset + slot.offset),
              ),
              goTypeInfo(slot.type),
            );
        });
        const value = goAggregate(box, words, r2);
        if (value) {
          (produced as AssignmentNode).value = value;
          let unresolved = false;
          walkAst(value, (node) => {
            if (node instanceof MemExpr) unresolved = true;
          });
          if (!unresolved) {
            for (
              const store of memory.discardCapturedStores(
                consumedStores,
                base,
                box.size,
              )
            ) {
              store.sourceStatement = new BlockNode(
                [store.addr, store.endAddr],
                [],
              );
            }
          }
        } else {fn.diagnostics.push(
            `/* reflow: unresolved Go boxed value at 0x${
              inst.addr.toString(16)
            } */`,
          );}
      }
    } else {
      const { signature } = plan;
      let index = 0;
      for (const param of signature.parameters) {
        const count = goSlots(param.type)!.length;
        const value = goAggregate(
          param.type,
          registers.slice(index, index + count).map((reg) => read(reg, inst)),
          r2,
        );
        if (value) plan.call.args.push(value);
        index += count;
      }
      plan.call.parameterTypes = signature.parameters.map((p) =>
        goTypeInfo(p.type)
      );
      const owner = signature.parameters[0]?.type.name;
      if (owner && signature.name.startsWith(owner + ".")) {
        const member = signature.name.slice(owner.length + 1);
        if (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(member) && plan.call.args[0]) {
          plan.call.callee = new MemberAccessExpr(
            plan.call.addrRange,
            plan.call.args[0],
            member,
          );
          plan.call.args.shift();
          plan.call.parameterTypes.shift();
        }
      }
    }
  }
  for (const inst of instructions) {
    if (
      inst.isReturn() && fn.goSignature &&
      (fn.goSignature.results.length > 1 ||
        fn.goSignature.results.some(goIsAggregate))
    ) {
      const results: ExprNode[] = [];
      let index = 0;
      for (const type of fn.goSignature.results) {
        const count = goSlots(type)!.length;
        const value = goAggregate(
          type,
          registers.slice(index, index + count).map((reg) => read(reg, inst)),
          r2,
        );
        if (!value) break;
        results.push(value);
        index += count;
      }
      if (results.length === fn.goSignature.results.length) {
        inst.sourceReturn = results.length > 1
          ? new TupleExpr([inst.addr, inst.endAddr], results)
          : results[0];
      }
    }
    if (inst.sourceStatement) continue;
    const rewrite = (expr: IRExpression): IRExpression => {
      if (expr instanceof RegisterExpression) {
        const known = regValue(snapshots.get(inst.addr), expr.register.name);
        if (known instanceof SourceValueExpression) return known;
        const mapped = map(expr, inst);
        if (
          mapped instanceof AbiProjectionExpr ||
          mapped instanceof MemberAccessExpr
        ) return new SourceValueExpression(mapped);
        return expr;
      }
      if (expr instanceof BinaryOpExpression) {
        return new BinaryOpExpression(
          expr.op,
          rewrite(expr.left),
          rewrite(expr.right),
          expr.integer,
        );
      }
      if (expr instanceof UnaryOpExpression) {
        return new UnaryOpExpression(
          expr.op,
          rewrite(expr.operand),
          expr.integer,
        );
      }
      if (expr instanceof AssignExpression) {
        return new AssignExpression(expr.dst, rewrite(expr.src));
      }
      return expr;
    };
    const effects = instructionExprs(inst).map(rewrite);
    if (effects.length) {
      inst.exprs = effects;
      inst.expr = effects.at(-1);
    }
  }
}

/** Restore the source signature after machine-value propagation has finished. */
export function finishGoValues(
  fn: FunctionNode,
  ir: IRFunction,
  arch?: ArchModel,
): void {
  const signature = ir.goSignature;
  if (signature) {
    const words = signature.parameters.flatMap((p) =>
      goValueWords(new VarRefExpr([0, 0], p.name, goTypeInfo(p.type)), p.type)
    );
    const replacements = new Map(ir.args.map((arg, i) => [arg.name, words[i]]));
    rewriteExpressions(
      fn.body,
      (expr, parent, key) =>
        expr instanceof VarRefExpr &&
          !(parent instanceof AssignmentNode && key === "target") &&
          replacements.get(expr.name)
          ? replacements.get(expr.name)!
          : expr,
    );
    fn.signature.parameters = signature.parameters.map((p) => ({
      name: p.name,
      type: goTypeInfo(p.type),
    }));
    fn.signature.returnTypes = signature.results.map(goTypeInfo);
    fn.signature.returnType = fn.signature.returnTypes[0] ??
      new TypeInfo("void", 0);
  }
  // clear and copy observe length only. An escaping unsafe.Slice also
  // exposes its capacity, so replacing it by its backing slice is unsound.
  const span = (call: CallExpr, shape: "string" | "slice") => {
    if (
      call.callee || call.args.length !== 2 ||
      call.func !== (shape === "string" ? "unsafe.String" : "unsafe.Slice")
    ) return;
    const [ptr, size] = call.args;
    const length = shape === "string" && size instanceof CastExpr
      ? size.expr
      : size;
    const data = ptr instanceof CastExpr ? ptr.expr : ptr;
    if (
      data instanceof AbiProjectionExpr &&
      length instanceof AbiProjectionExpr &&
      data.representation === shape && length.representation === shape &&
      data.word === 0 && length.word === 1 &&
      data.sourceType === length.sourceType &&
      data.value === length.value && (shape === "string" ||
        (data.sourceType === "[]uint8" || data.sourceType === "[]byte") &&
          ptr instanceof CastExpr && ptr.toType.name === "byte*")
    ) return data.value;
  };
  rewriteExpressions(fn.body, (expr) => {
    if (expr instanceof CallExpr && !expr.callee) {
      if (expr.func === "unsafe.String") return span(expr, "string") ?? expr;
      if (expr.func === "clear" || expr.func === "copy") {
        expr.args = expr.args.map((arg) =>
          arg instanceof CallExpr ? span(arg, "slice") ?? arg : arg
        );
      }
    }
    if (
      expr instanceof BinaryExpr &&
      (expr.op === BinaryOperator.Eq || expr.op === BinaryOperator.Ne)
    ) {
      const word = expr.left instanceof AbiProjectionExpr
        ? expr.left
        : expr.right instanceof AbiProjectionExpr
        ? expr.right
        : undefined;
      const other = word === expr.left ? expr.right : expr.left;
      if (
        word?.representation === "interface" && word.word === 0 &&
        other instanceof ConstExpr && other.value === 0
      ) {
        return new BinaryExpr(
          expr.addrRange,
          expr.op,
          word.value,
          new ConstExpr(expr.addrRange, 0, word.value.typeInfo),
          TypeInfo.boolean(),
        );
      }
    }
    return expr;
  });
  if (arch) {
    const cleanup = new PrologueEpilogueFilter(arch);
    forEachStatementList(fn.body, (list) => {
      if (!(list.at(-1) instanceof ReturnNode)) return;
      const filtered = cleanup.filter(list, signature?.results.length === 0);
      list.splice(0, list.length, ...filtered);
    }, "post");
    cleanup.eliminateDeadCode(fn.body.statements);
  }
  const reads = new Set(variableReads(fn.body).map((v) => v.name));
  walkAst(fn.body, (node) => {
    if (node instanceof TupleAssignmentNode) {
      node.targets = node.targets.map((target) =>
        target instanceof VarRefExpr && !reads.has(target.name)
          ? new VarRefExpr(target.addrRange, "_")
          : target
      );
    }
  });
  const temporaries = new Set(
    ir.locals.filter((v) => v.sourceValue).map((v) => v.name),
  );
  forEachStatementList(fn.body, (list) => {
    for (let i = 1; i < list.length; i++) {
      let previous = i - 1;
      while (
        previous >= 0 && list[previous] instanceof VariableDeclNode &&
        !(list[previous] as VariableDeclNode).initializer
      ) previous--;
      const prior = list[previous], ret = list[i];
      const name = prior instanceof VariableDeclNode
        ? prior.name
        : prior instanceof AssignmentNode && prior.target instanceof VarRefExpr
        ? prior.target.name
        : undefined;
      const value = prior instanceof VariableDeclNode
        ? prior.initializer
        : prior instanceof AssignmentNode
        ? prior.value
        : undefined;
      const first = ret instanceof ReturnNode && ret.expr instanceof TupleExpr
        ? ret.expr.values[0]
        : ret instanceof ReturnNode
        ? ret.expr
        : undefined;
      if (
        !name || !value || !(ret instanceof ReturnNode) ||
        !temporaries.has(name) || !(first instanceof VarRefExpr) ||
        first.name !== name || variableReads(ret, name).length !== 1
      ) continue;
      replaceVariableReads(ret, name, () => value as ExprNode);
      if (prior instanceof VariableDeclNode) {
        prior.initializer = undefined;
      } else {
        list.splice(previous, 1);
        i--;
      }
    }
  }, "post");
}
