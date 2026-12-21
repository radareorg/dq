import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  ReturnNode,
  TupleAssignmentNode,
  TupleExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { FunctionCFG, InstructionInfo } from "../r2/RadareInterface.ts";
import type { GoFunctionFact } from "./Go.ts";
import { GoKind, type GoSignature, type GoType } from "./GoMetadata.ts";
import { goIdentifier } from "./GoTypes.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/Operands.ts";

export type GoBuiltin =
  | "len"
  | "cap"
  | "close"
  | "send"
  | "receive"
  | "offer"
  | "tryReceive"
  | "lookup"
  | "mapSet"
  | "mapIncrement"
  | "delete"
  | "clear";

function sameType(a?: GoType, b?: GoType) {
  return !!a && !!b && a.kind === b.kind && a.name === b.name &&
    a.size === b.size;
}

function word(type?: GoType) {
  return type?.size === 8 && type.kind >= GoKind.Int &&
    type.kind <= GoKind.Uintptr;
}

const code = (i: InstructionInfo) => i.opcode ?? "";
const meaningful = (i: InstructionInfo) => !/^nop\b/.test(code(i));

/** Check both ends of a small ABIInternal frame after the stack retry has been removed. */
function frame(ops: string[]) {
  const arm = /^str x30, \[sp, -(0x[\da-f]+|\d+)\]!$/.exec(ops[0]);
  if (
    arm && ops[1] === "stur x29, [sp, -8]" && ops[2] === "sub x29, sp, 8" &&
    Number(arm[1]) >= 16
  ) {
    return {
      arm: true,
      size: Number(arm[1]),
      restore: ["ldur x29, [sp, -8]", `ldr x30, [sp], ${arm[1]}`, "ret"],
    };
  }
  const x86 = /^sub rsp, (0x[\da-f]+|\d+)$/.exec(ops[2]);
  if (
    x86 && ops[0] === "push rbp" && ops[1] === "mov rbp, rsp" &&
    Number(x86[1]) >= 8
  ) {
    return {
      arm: false,
      size: Number(x86[1]),
      restore: [`add rsp, ${x86[1]}`, "pop rbp", "ret"],
    };
  }
}
function exact(actual: string[], ...expected: string[]) {
  return actual.length === expected.length &&
    actual.every((s, i) => s === expected[i]);
}

function payloadSlot(op: string, arm: boolean, first = false) {
  const slot =
    (arm
      ? /^add (x[01]), sp, (0x[\da-f]+|\d+)$/
      : /^lea (rax|rbx), \[rsp \+ (0x[\da-f]+|\d+)\]$/).exec(op);
  if (!slot || first !== (slot[1] === "x0" || slot[1] === "rax")) return;
  const offset = Number(slot[2]);
  if (offset % 8 || offset < (arm ? 8 : 0)) return;
  const address = arm ? `[sp, ${slot[2]}]` : `qword [rsp + ${slot[2]}]`;
  return { offset, address };
}

function boolean(t: GoType | undefined) {
  return t?.kind === GoKind.Bool && t.name === "bool" && t.size === 1;
}

function mapVariant(key: GoType) {
  if (word(key)) return "fast64";
  if (
    key.size === 4 && (key.kind === GoKind.Int32 || key.kind === GoKind.Uint32)
  ) return "fast32";
  if (key.kind === GoKind.String && key.size === 16) return "faststr";
}

/** A type descriptor must match the specific map, including the key and element. */
function mapSetup(
  ops: InstructionInfo[],
  { arm, size }: { arm: boolean; size: number },
  map: GoType,
  variant: ReturnType<typeof mapVariant>,
) {
  if (!map.runtimeAddress) return false;
  const setup = [arm ? "mov x1, x0" : "mov rbx, rax"];
  if (variant) {
    setup.unshift(
      arm
        ? "mov x2, x1"
        : variant === "fast32"
        ? "mov ecx, ebx"
        : "mov rcx, rbx",
    );
  }
  if (variant === "faststr") {
    // Keep the length before moving the pointer. The pointer spill must target its home slot.
    const home = "0x" + (size + (arm ? 16 : 24)).toString(16);
    setup.unshift(
      arm ? `str x1, [sp, ${home}]` : `mov qword [rsp + ${home}], rbx`,
      arm ? "mov x3, x2" : "mov rdi, rcx",
    );
  }
  if (!exact(ops.slice(0, setup.length).map(code), ...setup)) return false;
  const addr = ops.slice(setup.length);
  if (!arm) {
    return addr.length === 1 &&
      /^lea rax, \[rip [+-] (?:0x[\da-f]+|\d+)\]$/.test(code(addr[0])) &&
      addr[0].ptr === map.runtimeAddress;
  }
  if (addr.length !== 2) return false;
  const page = /^adrp x0, (0x[\da-f]+)$/.exec(code(addr[0]));
  const offset = /^add x0, x0, (0x[\da-f]+|\d+)$/.exec(code(addr[1]));
  return !!page && !!offset &&
    Number(page[1]) + Number(offset[1]) === map.runtimeAddress;
}

/** Require one verified runtime operation and account for every other instruction. */
export function identifyGoBuiltin(
  cfg: FunctionCFG,
  entry: number,
  sig: GoSignature,
  at: (addr: number) => GoFunctionFact | undefined,
): GoBuiltin | undefined {
  const params = sig.parameters, results = sig.results;
  const container = params[0]?.type;
  if (
    !container || ![GoKind.Map, GoKind.Chan].includes(container.kind) ||
    container.size !== 8 ||
    params.length > (container.kind === GoKind.Map ? 3 : 2) ||
    results.length > 3 || cfg.blocks.length > 4 ||
    cfg.exceptionHandlers?.length
  ) return;
  const head = cfg.blocks.find((b) => b.addr === entry);
  if (!head) return;
  const split = !head.ops.length && head.succs.length === 1;
  const body = split ? cfg.blocks.find((b) => b.addr === head.succs[0]) : head;
  if (!body || body === head && split) return;
  const ops = body.ops.filter(meaningful), text = ops.map(code);
  const stack = frame(text);
  if (!stack) return;
  const { arm, restore } = stack;
  const index = text.findIndex((op) => op.startsWith(arm ? "bl " : "call "));
  const dest = ops[index]?.jump;
  if (index < 3 || dest === undefined) return;
  const target = at(dest);
  if (!target || target.abi === "abi0" || target.addr !== dest) {
    return;
  }
  const name = target.name, before = ops.slice(3, index);
  const after = text.slice(index + 1);
  const select = name === "runtime.selectnbsend" ||
    name === "runtime.selectnbrecv";
  if (cfg.blocks.length !== Number(split) + (select ? 3 : 1)) return;
  if (!select && (body.succs.length || !exact(after.slice(-3), ...restore))) {
    return;
  }
  const tail = after.slice(0, -3);
  const element = container.element, arg = params[1]?.type;
  if (!element) return;
  const pair = results.length === 2 && boolean(results[1]);
  if (container.kind === GoKind.Map) {
    const key = container.key;
    const variant = key && arg ? mapVariant(key) : undefined;
    if (!key || container.name !== `map[${key.name}]${element.name}`) return;
    const write = variant && name === "runtime.mapassign_" + variant;
    const saved = params[2]?.type, stringKey = variant === "faststr";
    const valueIndex = stringKey ? 3 : 2;
    const offset = "0x" +
      (stack.size + 8 * (valueIndex + (arm ? 1 : 2))).toString(16);
    const slot = arm ? `[sp, ${offset}]` : `qword [rsp + ${offset}]`;
    if (saved) {
      // The incoming value must survive the runtime call in its ABI home.
      const spill = stringKey ? 1 : 0;
      const save = arm
        ? `str x${valueIndex}, ${slot}`
        : `mov ${slot}, ${stringKey ? "rdi" : "rcx"}`;
      if (
        !write || !sameType(saved, element) || before[spill]?.opcode !== save
      ) return;
      before.splice(spill, 1);
    }
    if (!mapSetup(before, stack, container, variant)) return;
    if (!arg) {
      return name === "runtime.mapclear" && !results.length && !tail.length
        ? "clear"
        : undefined;
    }
    if (!variant || !sameType(arg, key)) return;
    if (write && !results.length && word(element)) {
      // Follow the returned element pointer through the entire update.
      if (!arm) {
        if (saved) {
          return exact(tail, `mov rdx, ${slot}`, "mov qword [rax], rdx")
            ? "mapSet"
            : undefined;
        }
        return exact(tail, "inc qword [rax]") ? "mapIncrement" : undefined;
      }
      const reg = /^ldr (x(?:[1-9]|1[0-7])), /.exec(tail[0])?.[1];
      if (!reg) return;
      const store = `str ${reg}, [x0]`;
      if (saved) {
        return exact(tail, `ldr ${reg}, ${slot}`, store) ? "mapSet" : undefined;
      }
      return exact(tail, `ldr ${reg}, [x0]`, `add ${reg}, ${reg}, 1`, store)
        ? "mapIncrement"
        : undefined;
    }
    if (
      name === `runtime.mapdelete_${variant}` && !results.length && !tail.length
    ) return "delete";
    if (
      name === `runtime.mapaccess${pair ? 2 : 1}_${variant}` &&
      results.length === (pair ? 2 : 1) && word(element) &&
      sameType(element, results[0]) &&
      exact(tail, arm ? "ldr x0, [x0]" : "mov rax, qword [rax]")
    ) return "lookup";
    return;
  }
  const direction = /^(chan<-|<-chan|chan) (.+)$/.exec(container.name);
  if (!direction || direction[2] !== element.name) return;
  if (!arg && !before.length && !tail.length) {
    if (
      name === "runtime.closechan" && direction[1] !== "<-chan" &&
      !results.length
    ) return "close";
    if (
      results.length === 1 && results[0].kind === GoKind.Int &&
      results[0].name === "int"
    ) {
      if (name === "runtime.chanlen") return "len";
      if (name === "runtime.chancap") return "cap";
    }
  }
  if (!word(element) || !before.length) return;
  if (select) {
    if (
      body.succs.length !== 2 || body.jump === undefined ||
      body.fail === undefined || body.jump === body.fail ||
      !body.succs.includes(body.jump) || !body.succs.includes(body.fail) ||
      !(arm
        ? after.length === 1 && after[0].startsWith("tbz w0, 0, ")
        : after.length === 2 && after[0] === "test al, al" &&
          after[1].startsWith("je "))
    ) return;
    const returns = (addr: number, ...values: string[]) => {
      const block = cfg.blocks.find((b) => b.addr === addr);
      return block && !block.succs.length &&
        exact(block.ops.filter(meaningful).map(code), ...values, ...restore);
    };
    const simple = results.length === 1 && boolean(results[0]) &&
      returns(body.fail, arm ? "orr x0, xzr, 1" : "mov eax, 1") &&
      returns(body.jump, arm ? "mov x0, xzr" : "xor eax, eax");
    if (name === "runtime.selectnbrecv") {
      if (
        arg || direction[1] === "chan<-" || before.length !== 2 ||
        code(before[0]) !== (arm ? "mov x1, x0" : "mov rbx, rax")
      ) return;
      const dest = code(before[1]);
      if (simple && dest === (arm ? "mov x0, xzr" : "xor eax, eax")) {
        return "tryReceive";
      }
      // selectnbrecv reports selection first and channel status second. A
      // closed channel selects the receive arm with a false status.
      const slot = payloadSlot(dest, arm, true);
      if (
        !slot || slot.offset + 8 > stack.size ||
        !sameType(results[0], element) || !boolean(results[1]) ||
        !boolean(results[2])
      ) return;
      if (
        arm
          ? returns(body.fail, `ldr x0, ${slot.address}`, "orr x2, xzr, 1") &&
            returns(body.jump, "mov x0, xzr", "mov x1, xzr", "mov x2, xzr")
          : returns(body.fail, `mov rax, ${slot.address}`, "mov ecx, 1") &&
            returns(body.jump, "xor eax, eax", "xor ebx, ebx", "mov ecx, ebx")
      ) return "tryReceive";
      return;
    }
    if (!simple || !arg) return;
  }
  // The slot the helper sees must be the one initialized or read by the wrapper.
  const slot = payloadSlot(code(before.at(-1)!), arm);
  if (!slot) return;
  const { address, offset } = slot;
  const store = before.slice(0, -1).map(code);
  if (arg) {
    // A spill in the caller's second home slot follows the saved LR or the pushed PC and BP.
    if (
      direction[1] === "<-chan" || !sameType(element, arg) ||
      !(offset + 8 <= stack.size || offset === stack.size + (arm ? 16 : 24)) ||
      !exact(store, arm ? `str x1, ${address}` : `mov ${address}, rbx`)
    ) return;
    if (name === "runtime.chansend1" && !results.length && !tail.length) {
      return "send";
    }
    return select ? "offer" : undefined;
  }
  if (
    direction[1] === "chan<-" || offset + 8 > stack.size ||
    !sameType(results[0], element) ||
    store.length &&
      !exact(store, arm ? `str xzr, ${address}` : `mov ${address}, 0`)
  ) return;
  if (
    name === "runtime.chanrecv1" && results.length === 1 &&
    exact(tail, arm ? `ldr x0, ${address}` : `mov rax, ${address}`)
  ) return "receive";
  if (
    name === "runtime.chanrecv2" && pair &&
    (arm
      ? exact(tail, `ldr x2, ${address}`, "mov x1, x0", "mov x0, x2")
      : exact(tail, `mov rcx, ${address}`, "mov ebx, eax", "mov rax, rcx"))
  ) return "receive";
}

/** Build ordinary calls, indexing, and comma-ok assignments with one evaluation. */
export function applyGoBuiltin(
  fn: FunctionNode,
  sig: GoSignature,
  op: GoBuiltin,
) {
  const range = fn.addrRange;
  const parameters = sig.parameters.map((p) => ({
    name: p.name,
    type: new TypeInfo(p.type.name, p.type.size * 8),
  }));
  const args = parameters.map((p) => new VarRefExpr(range, p.name, p.type));
  const shadows = new Set(args.map((a) => goIdentifier(a.name)));
  if (shadows.size !== args.length || shadows.has(op)) return;
  fn.signature.parameters = parameters;
  fn.signature.returnTypes = sig.results.map((t) =>
    new TypeInfo(t.name, t.size * 8)
  );
  if (sig.results.length) fn.signature.returnType = fn.signature.returnTypes[0];
  if (op === "mapSet" || op === "mapIncrement") {
    const element = sig.parameters[0].type.element!;
    const type = new TypeInfo(element.name, element.size * 8);
    const slot = new ArrayAccessExpr(range, args[0], args[1], type);
    const value = op === "mapSet" ? args[2] : new BinaryExpr(
      range,
      BinaryOperator.Add,
      slot,
      new ConstExpr(range, 1),
      type,
    );
    fn.body.statements = [new AssignmentNode(range, slot, value)];
    return;
  }
  const call = new CallExpr(range, op, args, fn.signature.returnType);
  if (op === "send") call.callKind = "go-send";
  if (op === "receive") call.callKind = "go-receive";
  if (op === "tryReceive") call.callKind = "go-select-receive";
  if (op === "offer") call.callKind = "go-select-send";
  if (op === "offer" || (op === "tryReceive" && sig.results.length === 1)) {
    const branch = (n: number) =>
      new BlockNode(range, [new ReturnNode(range, new ConstExpr(range, n))]);
    fn.body.statements = [new IfNode(range, call, branch(1), branch(0))];
    return;
  }
  const expr = op === "lookup"
    ? new ArrayAccessExpr(range, args[0], args[1], fn.signature.returnType)
    : call;
  if (sig.results.length >= 2) {
    const vars = fn.signature.returnTypes.slice(0, 2).map((t, i) => {
      let name = i ? "ok" : "value";
      while (shadows.has(name)) name += "_";
      return new VarRefExpr(range, name, t);
    });
    const assign = new TupleAssignmentNode(range, vars, expr);
    fn.body.statements = vars.map((v) =>
      new VariableDeclNode(range, v.name, v.typeInfo!)
    );
    if (op === "tryReceive") {
      const branch = (values: ExprNode[]) =>
        new BlockNode(range, [
          new ReturnNode(range, new TupleExpr(range, values)),
        ]);
      fn.body.statements.push(
        new IfNode(
          range,
          assign,
          branch([...vars, new ConstExpr(range, 1)]),
          branch(sig.results.map(() => new ConstExpr(range, 0))),
        ),
      );
    } else {
      fn.body.statements.push(
        assign,
        new ReturnNode(range, new TupleExpr(range, [...vars])),
      );
    }
  } else {
    fn.body.statements = [
      sig.results.length
        ? new ReturnNode(range, expr)
        : new ExprStmtNode(range, expr),
    ];
  }
}
