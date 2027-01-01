import { ArchModel } from "../src/arch/ArchUtils.ts";
import { unassignedLocalReads } from "../src/ast/AstTraversal.ts";
import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { UnaryOperator } from "../src/ir/IRTypes.ts";
import { recoverAmd64VaList } from "../src/structurer/Amd64VaList.ts";

const gp = ["rdi", "rsi", "rdx", "rcx", "r8", "r9"];
const fp = Array.from({ length: 8 }, (_, i) => "xmm" + i);
const arch = ArchModel.fromRegisterProfile({
  reg_info: [...gp, "rax", "rsp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 8,
  })),
  alias_info: [{ role_str: "SP", reg: "rsp" }],
});
const reg = (name: string) => new IRRegister(name, 64);
const mem = (off: number, size = 64) =>
  new IRMemoryRef(reg("rsp"), off, undefined, 1, size);
const constant = (value: number) => new IRConstant(value, 64);
const r: [number, number] = [4, 8];
const v = (name: string) => new VarRefExpr(r, name);
const c = (value: number) => new ConstExpr(r, value);
const gen = new CCodeGenerator();

for (
  const mode of [
    "direct",
    "checked",
    "fp save",
    "gp save",
    "fp offset",
    "save pointer",
    "stack pointer",
    "clobber",
    "split",
    "later use",
    "real input",
    "fixed prototype",
    "wrong consumer",
    "partial write",
    "other ABI",
  ]
) {
  const ir = new IRFunction("write", 4);
  const named = mode === "checked" ? 2 : 1;
  ir.callingConvention = {
    name: "amd64",
    args: gp,
    registerVarargs: {
      floating: fp,
      sharedPositions: mode === "other ABI",
      stackOffset: 0,
    },
  };
  const type = new TypeInfo("va_list", 0);
  ir.localVarFacts = [{
    name: "args",
    kind: "local",
    type,
    source: "afvj",
    confidence: "high",
    storage: { kind: "stack", base: "rsp", baseRole: "stack", offset: -232 },
  }];
  const insts: IRInstruction[] = [];
  let block = 4;
  function emit(mnemonic: string, ops: IROperand[], opcode = IROpcode.Assign) {
    const addr = 4 + insts.length * 4;
    const i = new IRInstruction(
      addr,
      addr + 4,
      opcode,
      ops,
      undefined,
      undefined,
      mnemonic,
    );
    ir.addInstruction(i, block);
    insts.push(i);
    return i;
  }
  for (let i = named; i < gp.length; i++) {
    emit("mov", [mem(-176 + i * 8), reg(mode === "gp save" ? "rax" : gp[i])]);
  }
  emit("test", [reg("al"), reg("al")], IROpcode.Cmp);
  const skip = emit("je", [], IROpcode.CJmp);
  block = skip.endAddr;
  fp.forEach((f, i) =>
    emit("movaps", [
      mem(-128 + i * 16, 128),
      reg(mode === "fp save" ? "xmm0" : f),
    ])
  );
  block = skip.jump = insts.at(-1)!.endAddr;
  const checked = mode === "checked";
  const dest = checked ? "r9" : "rcx";
  emit("lea", [reg(dest), mem(-232)]);
  emit("mov", [
    mem(-232, mode === "partial write" ? 16 : 32),
    constant(named * 8),
  ]);
  emit("mov", [mem(-228, 32), constant(mode === "fp offset" ? 64 : 48)]);
  emit("lea", [reg("rax"), mem(mode === "stack pointer" ? 16 : 8)]);
  const overflow = emit("mov", [mem(-224), reg("rax")]);
  if (mode === "split") block = overflow.endAddr;
  emit("lea", [reg("rax"), mem(mode === "save pointer" ? -168 : -176)]);
  if (mode === "clobber") emit("mov", [reg("rax"), reg("rdi")]);
  emit("mov", [mem(-216), reg("rax")]);
  const use = emit("call", [], IROpcode.Call);
  use.callTarget = checked
    ? "__vsnprintf_chk"
    : mode === "wrong consumer"
    ? "snprintf"
    : "vsnprintf";

  const decl = new VariableDeclNode(
    r,
    "args",
    type,
    checked ? undefined : c(named * 8),
  );
  const body: AstNode[] = [decl];
  if (checked) body.push(new AssignmentNode(r, v("args"), c(named * 8)));
  const call = new CallExpr([use.addr, use.endAddr], "vsnprintf", [
    v("s"),
    c(48),
    v("arg" + named),
    checked ? v("args") : new UnaryExpr(r, UnaryOperator.AddressOf, v("args")),
  ]);
  body.push(new ExprStmtNode(call.addrRange, call));
  if (mode === "later use" || mode === "real input") {
    body.push(
      new ExprStmtNode(
        r,
        new CallExpr(r, "other", [v(mode === "later use" ? "args" : "arg5")]),
      ),
    );
  }
  const fn = new FunctionNode(r, "write", {
    name: "write",
    returnType: TypeInfo.integer(32),
    returnTypeSource: mode === "fixed prototype" ? "r2" : "default",
    parameters: [...gp, ...fp, "^"].map((storage, i) => ({
      storage,
      name: "arg" + (i + 1),
      weakType: i < 6,
      type: storage.startsWith("xmm")
        ? new TypeInfo("double", 64)
        : TypeInfo.integer(64),
    })),
  }, new BlockNode(r, body));
  const before = gen.generateFunction(fn);
  recoverAmd64VaList(fn, ir, insts, arch);
  const text = gen.generateFunction(fn);
  if (checked || mode === "direct") {
    if (
      !fn.attributes.variadic || !text.includes(", ...)") ||
      !text.includes("va_start(args, arg" + named + ");") ||
      !text.includes(
        "vsnprintf(s, 48, arg" + named + ", args);\n    va_end(args);",
      ) ||
      unassignedLocalReads(fn.body, arch).size
    ) throw Error(mode + " " + text);
  } else if (text !== before || fn.attributes.variadic) {
    throw Error(mode + " " + text);
  }
  console.log("PASS SysV va_list " + mode);
}
