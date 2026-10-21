import type { CallableRecoveryContext } from "../src/analysis/CallableRecovery.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { recoverNativeCallable } from "../src/semantics/CallableNative.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function fixture(bits = 64, x64 = false) {
  const names = x64
    ? ["rdi", "rsi", "rdx", "rcx", "r8", "r9", "rax", "r10"]
    : Array.from({ length: 8 }, (_, index) =>
      `${bits === 64 ? "x" : "r"}${index}`);
  const narrow = (name: string) =>
    x64
      ? ({ rdi: "edi", rsi: "esi", rdx: "edx", rcx: "ecx", rax: "eax" }[name] ??
        `${name}d`)
      : `w${name.slice(1)}`;
  const arch = ArchModel.fromRegisterProfile({
    alias_info: names.slice(0, 6).map((reg, index) => ({
      role_str: `A${index}`,
      reg,
    })),
    reg_info: names.flatMap((name, index) => [
      { name, size: bits, offset: index * bits, type_str: "gpr" },
      ...(bits === 64
        ? [{
          name: narrow(name),
          size: 32,
          offset: index * bits,
          type_str: "gpr",
        }]
        : []),
    ]),
  });
  const register = (name: string) =>
    new RegisterExpression(new IRRegister(name, arch.registerBitWidth(name)));
  const constant = (n: number) =>
    new ConstantExpression(new IRConstant(n, bits));
  let nextAddress = 0;
  const assign = (name: string, source: IRExpression) => {
    const addr = nextAddress;
    nextAddress += 4;
    return new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(register(name), source),
    );
  };
  const memory = (base: string, offset = bits / 8 + 8, width = bits) =>
    new MemoryExpression(
      new IRMemoryRef(register(base).register, offset, undefined, 1, width),
    );
  const pointer = (name: string) => new TypeInfo(name, bits, true);
  const integer = TypeInfo.integer(32);
  const params: any[] = [
    { name: "transform", type: pointer("Transform"), storage: names[0] },
    { name: "value", type: integer, storage: names[1] },
  ];
  const aliases = new Map<string, string>([["Transform", "int (^)(int)"]]);
  const r2: any = {
    getTypeAlias: (name: string) => aliases.get(name),
    getBaseTypeSizes: () => new Map([["int", 32], ["long", bits]]),
  };
  const call = new IRInstruction(100, 104, IROpcode.Call, [
    register(names[6]).register,
  ]);
  function context(
    insts: IRInstruction[],
    loop = false,
  ): CallableRecoveryContext {
    const block = new IRBasicBlock(0);
    block.instructions = [...insts, call];
    if (loop) block.predecessors.add(block);
    return {
      arch,
      r2,
      currentInsts: block.instructions,
      instructionBlocks: new Map(
        block.instructions.map((inst) => [inst.addr, block.addr]),
      ),
      basicBlocks: new Map([[block.addr, block]]),
      currentFunctionParams: params,
      fact: {
        addr: call.addr,
        target: names[6],
        args: [],
        confidence: "high",
        provenance: [],
      },
      machineArgs: [],
      mapExpr: (expr) =>
        expr instanceof ConstantExpression
          ? new ConstExpr([100, 104], Number(expr.constant.value))
          : new VarRefExpr([100, 104], expr.toString()),
      mapOperand: (operand) => new VarRefExpr([100, 104], operand.toString()),
    };
  }
  return {
    bits,
    names,
    narrow,
    arch,
    register,
    constant,
    assign,
    memory,
    params,
    aliases,
    r2,
    pointer,
    integer,
    call,
    context,
  };
}

for (const [bits, x64] of [[32, false], [64, false], [64, true]] as const) {
  const f = fixture(bits, x64);
  const { names: n } = f;
  const load = f.assign(n[6], f.memory(n[0]));
  const recovered = recoverNativeCallable(f.context([load]), f.call);
  assert(
    `${bits}-bit ${
      x64 ? "x86" : "ARM"
    } block uses pointerBytes+8 and hides only block object`,
    recovered?.abi === "objc-block" &&
      recovered.callee.toString() === "transform" &&
      recovered.args.map(String).join() === "value" &&
      recovered.context?.toString() === "transform" &&
      recovered.resultType.size === 32,
  );
  assert(
    `${bits}-bit wrong invoke offset is insufficient`,
    recoverNativeCallable(
      f.context([f.assign(n[6], f.memory(n[0], bits / 8 + 12))]),
      f.call,
    ) === undefined,
  );
  assert(
    `${bits}-bit unknown block signature preserves machine call`,
    (() => {
      f.aliases.set("Transform", "int (*)()");
      const value = recoverNativeCallable(f.context([load]), f.call);
      f.aliases.set("Transform", "int (^)(int)");
      return value === undefined;
    })(),
  );
  assert(
    `${bits}-bit wrong invoke load width is rejected`,
    recoverNativeCallable(
      f.context([f.assign(n[6], f.memory(n[0], bits / 8 + 8, bits / 2))]),
      f.call,
    ) === undefined,
  );
  assert(
    `${bits}-bit replaced block context is rejected`,
    recoverNativeCallable(
      f.context([load, f.assign(n[0], f.constant(9))]),
      f.call,
    ) === undefined,
  );
  assert(
    `${bits}-bit modified invoke storage is rejected`,
    (() => {
      const store = new IRInstruction(
        8,
        12,
        IROpcode.Assign,
        [],
        new AssignExpression(f.memory(n[0]), f.constant(9)),
      );
      return recoverNativeCallable(f.context([load, store]), f.call) ===
        undefined;
    })(),
  );
  assert(
    `${bits}-bit incoming backedge cannot prove original block`,
    recoverNativeCallable(f.context([load], true), f.call) === undefined,
  );
  assert(
    `${bits}-bit intervening unknown effects reject binding`,
    (() => {
      const unknown = new IRInstruction(
        8,
        12,
        IROpcode.Invalid,
        [],
        new UnknownEffectExpression("opaque"),
      );
      return recoverNativeCallable(f.context([load, unknown]), f.call) ===
        undefined;
    })(),
  );
  f.params[0].type = f.pointer("Transform const");
  assert(
    `${bits}-bit qualified block aliases resolve`,
    recoverNativeCallable(f.context([load]), f.call)?.abi === "objc-block",
  );
}

{
  const f = fixture();
  const n = f.names;
  f.params.splice(1, 1, {
    name: "transform_target",
    type: f.pointer("void*"),
    storage: n[1],
  }, { name: "value", type: f.integer, storage: n[2] });
  f.aliases.set("gint", "int");
  f.aliases.set("gpointer", "void *");
  f.aliases.set("Transform", "gint (*)(gint, gpointer)");
  const code = f.assign(n[6], f.register(n[0]));
  const arg = f.assign(f.narrow(n[0]), f.register(f.narrow(n[2])));
  const full = recoverNativeCallable(f.context([code, arg]), f.call);
  assert(
    "Vala generated C callback preserves explicit userdata without association metadata",
    full?.abi === "function-pointer" &&
      full.args.map(String).join() === "value,transform_target" &&
      full.context === undefined,
  );
  (f.params[0].type as any).callable = {
    abi: "vala-delegate",
    resultType: f.integer,
    parameterTypes: [f.integer],
    contextParameter: "transform_target",
    contextArgumentIndex: 1,
  };
  const bound = recoverNativeCallable(f.context([code, arg]), f.call);
  assert(
    "explicit Vala association plus real mov w0,w2 recovers targeted delegate",
    bound?.abi === "vala-delegate" &&
      bound.args.map(String).join() === "value" &&
      bound.context?.toString() === "transform_target",
  );
  f.params[1].type = new TypeInfo("double", 64);
  assert(
    "Vala association cannot turn a numeric source value into object context",
    recoverNativeCallable(f.context([code, arg]), f.call) === undefined,
  );
  f.params[1].type = f.pointer("void*");
  assert(
    "replaced Vala context is not inferred from target suffix",
    recoverNativeCallable(
      f.context([code, arg, f.assign(n[1], f.constant(8))]),
      f.call,
    ) === undefined,
  );
  assert(
    "partial code pointer writes cannot be widened into a callable",
    recoverNativeCallable(
      f.context([f.assign(f.narrow(n[6]), f.register(f.narrow(n[0]))), arg]),
      f.call,
    ) === undefined,
  );
  assert(
    "narrow writes to code alias invalidate prior full pointer",
    recoverNativeCallable(
      f.context([code, f.assign(f.narrow(n[6]), f.constant(1)), arg]),
      f.call,
    ) === undefined,
  );
  (f.params[0].type as any).callable.contextArgumentIndex = 0;
  const contextFirst = f.assign(n[0], f.register(n[1]));
  const valueSecond = f.assign(f.narrow(n[1]), f.register(f.narrow(n[2])));
  const custom = recoverNativeCallable(
    f.context([code, contextFirst, valueSecond]),
    f.call,
  );
  assert(
    "Vala configured context position need not be trailing",
    custom?.args.map(String).join() === "value" &&
      custom.context?.toString() === "transform_target",
  );
  delete (f.params[0].type as any).callable;
  f.aliases.set("Transform", "int (*)()");
  assert(
    "older r2 lost prototype remains conservative",
    recoverNativeCallable(f.context([code, arg]), f.call) === undefined,
  );
  f.aliases.set("Transform", "int (*)(int)");
  const plain = recoverNativeCallable(f.context([code, arg]), f.call);
  assert(
    "targetless Vala delegate remains a plain function pointer",
    plain?.abi === "function-pointer" && plain.args.length === 1 &&
      plain.context === undefined,
  );
}

{
  const f = fixture();
  f.params[0] = {
    name: "transform",
    type: f.pointer("AddCapture*"),
    storage: f.names[0],
  };
  f.r2.getCPlusPlusFunctionAt = () => ({
    name: "operator()",
    owner: "AddCapture",
    isStatic: false,
    isConst: true,
    parameterTypes: ["int"],
  });
  f.r2.getFunctionType = () => ({ ret: "int", args: [] });
  const ctx = f.context([]);
  (ctx.fact as any).target = "sym.AddCapture::operator()";
  (ctx.fact as any).targetAddr = 4096;
  const value = recoverNativeCallable(ctx, f.call);
  assert(
    "resolved C++ operator preserves capture object and source arg",
    value?.abi === "cpp-callable" &&
      value.callee.toString() === "(*transform)" &&
      value.args.map(String).join() === "value",
  );
  f.r2.getCPlusPlusFunctionAt = () => ({
    name: "operator()",
    owner: "OtherCapture",
    isConst: true,
    parameterTypes: ["int"],
  });
  assert(
    "unrelated C++ receiver type cannot invent a lambda",
    recoverNativeCallable(ctx, f.call) === undefined,
  );
  f.r2.getCPlusPlusFunctionAt = () => ({
    name: "operator()",
    owner: "AddCapture",
    isStatic: true,
    parameterTypes: ["int"],
  });
  assert(
    "static C++ call operator does not consume this",
    recoverNativeCallable(ctx, f.call) === undefined,
  );
  f.r2.getCPlusPlusFunctionAt = () => ({
    name: "operator()",
    owner: "AddCapture",
    isStatic: false,
    parameterTypes: ["int"],
  });
  assert(
    "missing static flag alone does not prove C++ implicit this",
    recoverNativeCallable(ctx, f.call) === undefined,
  );
}

for (const bits of [32, 64]) {
  const f = fixture(bits);
  const bytes = bits / 8;
  const fields = [
    { name: "__isa", type: "void *", offset: 0 },
    { name: "__flags", type: "int", offset: bytes },
    { name: "__reserved", type: "int", offset: bytes + 4 },
    { name: "__FuncPtr", type: "int (*)(int)", offset: bytes + 8 },
    { name: "__descriptor", type: "descriptor *", offset: bytes * 2 + 8 },
  ];
  f.r2.getStructsJson = () => [{ name: "BlockHeader", fields }];
  f.aliases.set("Transform", "BlockHeader *");
  const load = f.assign(f.names[6], f.memory(f.names[0]));
  assert(
    `${bits}-bit typed Clang DWARF block header proves invoke role`,
    recoverNativeCallable(f.context([load]), f.call)?.abi === "objc-block",
  );
  fields[1].type = "float";
  assert(
    `${bits}-bit field names and offsets alone do not prove block header`,
    recoverNativeCallable(f.context([load]), f.call) === undefined,
  );
  fields[1].type = "int";
  fields[4].offset += 4;
  assert(
    `${bits}-bit incomplete ABI block header is rejected`,
    recoverNativeCallable(f.context([load]), f.call) === undefined,
  );
}

{
  const f = fixture();
  f.aliases.set("Transform", "long (^)(long)");
  const load = f.assign(f.names[6], f.memory(f.names[0]));
  f.params[1].type = new TypeInfo("long", 64);
  assert(
    "full-width integer arguments retain their native meaning",
    recoverNativeCallable(f.context([load]), f.call)?.args[0].toString() ===
      "value",
  );
  f.params[1].type = new TypeInfo("double", 64);
  assert(
    "GPR storage cannot reinterpret a source double as integer callback argument",
    recoverNativeCallable(f.context([load]), f.call) === undefined,
  );
  f.params[1].type = f.pointer("void *");
  assert(
    "pointer to integer requires an explicit cast rather than direct invocation",
    recoverNativeCallable(f.context([load]), f.call) === undefined,
  );
  f.aliases.set("Transform", "long (^)(void *)");
  assert(
    "matching pointer arguments preserve their declared meaning",
    recoverNativeCallable(f.context([load]), f.call)?.args[0].toString() ===
      "value",
  );
  f.params[1].type = new TypeInfo("long", 64);
  assert(
    "integer to pointer requires an explicit cast rather than direct invocation",
    recoverNativeCallable(f.context([load]), f.call) === undefined,
  );
  f.aliases.set("Transform", "long (^)(long)");
  const typedFloat = new ConstantExpression(
    new IRConstant(1, 64, new TypeInfo("double", 64)),
  );
  assert(
    "floating typed constants cannot be silently reinterpreted as integer arguments",
    recoverNativeCallable(
      f.context([load, f.assign(f.names[1], typedFloat)]),
      f.call,
    ) === undefined,
  );
}

{
  const f = fixture();
  f.params.splice(1, 1, {
    name: "transform_target",
    type: f.pointer("void*"),
    storage: f.names[1],
  }, { name: "value", type: f.integer, storage: f.names[2] });
  f.aliases.set("Transform", "int (*)(int, void *)");
  const code = f.assign(f.names[6], f.register(f.names[0]));
  const argument = f.assign(f.names[0], f.register(f.names[2]));
  assert(
    "real Vala full-register move preserves low gint source view",
    recoverNativeCallable(f.context([code, argument]), f.call)?.args.map(String)
      .join() === "value,transform_target",
  );
  f.params[2].type = new TypeInfo("long", 64);
  assert(
    "projecting a full move cannot omit a wide-to-narrow source conversion",
    recoverNativeCallable(f.context([code, argument]), f.call) === undefined,
  );
}
