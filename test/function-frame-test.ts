import { markWrapperTail } from "../src/passes/WrapperTail.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { markArm64TailBranch } from "../src/semantics/Arm64Frame.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { ReturnNode } from "../src/ast/HighLevelAST.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
const profile = {
  alias_info: [{ role_str: "A0", reg: "rdi" }, { role_str: "R0", reg: "rax" }, {
    role_str: "SP",
    reg: "rsp",
  }],
  reg_info: ["rax", "rdi", "rbx", "rsp", "rbp", "rip"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
};
function frame(attrs: string, mangledName?: string) {
  const fn = new IRFunction("main", 0x1000);
  fn.attributes = functionAttributes(attrs);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 64));
  fn.addInstruction(
    new IRInstruction(
      0x1000,
      0x1004,
      IROpcode.Assign,
      [],
      new AssignExpression(
        reg("rsp"),
        new BinaryOpExpression(
          "-",
          reg("rsp"),
          new ConstantExpression(new IRConstant(16, 64)),
        ),
      ),
    ),
    0x1000,
  );
  fn.addInstruction(
    new IRInstruction(
      0x1004,
      0x1008,
      IROpcode.Assign,
      [],
      new AssignExpression(
        reg("rbx"),
        new ConstantExpression(new IRConstant(7, 64)),
      ),
    ),
    0x1000,
  );
  fn.addInstruction(
    new IRInstruction(
      0x1008,
      0x100c,
      IROpcode.Assign,
      [],
      new AssignExpression(
        reg("rax"),
        new ConstantExpression(new IRConstant(9, 64)),
      ),
    ),
    0x1000,
  );
  fn.addInstruction(new IRInstruction(0x100c, 0x100d, IROpcode.Ret), 0x1000);
  new DeadCodeElimPass().apply(fn);
  const ast = new Structurer({
    getRegisterProfile: () => profile,
    getMangledName: () => mangledName,
  } as any).structure(fn);
  return { fn, ast, code: new CCodeGenerator().generateFunction(ast) };
}
for (const attrs of ["K", "Q"]) {
  const result = frame(attrs);
  assert(
    `${attrs} preserves explicit stack and register state`,
    result.code.includes("rsp") && result.code.includes("rbx") &&
      result.code.includes("7"),
  );
  assert(
    `${attrs} does not invent main parameters or an ABI result`,
    result.ast.signature.parameters.length === 0 &&
      !/return (?:rax|eax|0|9)/.test(result.code),
  );
}
const ordinary = frame("");
assert(
  "ordinary function cleanup still removes frame bookkeeping",
  !ordinary.code.includes("rsp"),
);
assert(
  "ordinary main signature recovery remains enabled",
  ordinary.ast.signature.parameters.length === 2,
);

GlobalConfig.set("lang", "swift");
const framelessSwift = frame("K", "_$s4main1fSiyF");
assert(
  "frameless Swift function returns the value described by its mangled type",
  framelessSwift.ast.body.statements.some((statement) =>
    statement instanceof ReturnNode && statement.expr !== undefined
  ) && framelessSwift.code.includes("return 9;"),
);
assert(
  "recovering a typed return preserves the explicit frame",
  framelessSwift.code.includes("rsp") && framelessSwift.code.includes("rbx"),
);

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "top" }, {
      role_str: "BP",
      reg: "base",
    }, { role_str: "LR", reg: "link" }],
    reg_info: ["top", "base", "link", "target"].map((name, i) => ({
      name,
      size: 64,
      offset: i * 64,
    })),
  });
  const [top, base, link, target] = ["top", "base", "link", "target"].map((n) =>
    new IRRegister(n, 64)
  );
  const block = new IRFunction("wrapper", 4).createBlock(4);
  const restore = new IRInstruction(
    4,
    8,
    IROpcode.Assign,
    [base, link, new IRMemoryRef(top)],
    undefined,
    undefined,
    "ldp",
  );
  const release = new IRInstruction(
    8,
    12,
    IROpcode.Assign,
    [top, top, new IRConstant(16, 64)],
    undefined,
    undefined,
    "add",
  );
  const jump = new IRInstruction(
    12,
    16,
    IROpcode.Jmp,
    [target],
    undefined,
    undefined,
    "br",
  );
  block.instructions.push(restore, release, jump);
  markArm64TailBranch(block, arch);
  assert("restored frame roles identify a tail transfer", !!jump.tailCall);
  jump.tailCall = false;
  release.operands[0] = { toString: () => "top" };
  markArm64TailBranch(block, arch);
  assert("a displayed operand cannot prove a frame release", !jump.tailCall);
  release.operands[0] = new IRRegister("top", 32);
  markArm64TailBranch(block, arch);
  assert("a narrow stack write cannot prove a frame release", !jump.tailCall);
  release.operands[0] = top;
  jump.operands[0] = link;
  markArm64TailBranch(block, arch);
  assert("a restored link is not a tail target", !jump.tailCall);
}

{
  const block = new IRFunction("shuffle", 4).createBlock(4);
  const dst = new IRRegister("x0", 64);
  const move = new IRInstruction(
    4,
    8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(dst),
      new RegisterExpression(new IRRegister("x1", 64)),
    ),
    undefined,
    "mov",
  );
  const jump = new IRInstruction(
    8,
    12,
    IROpcode.Jmp,
    [],
    undefined,
    undefined,
    "b",
  );
  const check = () =>
    markWrapperTail(
      block,
      ArchModel.fromRegisterProfile(),
      (addr) => ({ addr, name: "callee" }),
    );
  block.instructions.push(move, jump);
  jump.jump = 4;
  check();
  assert("local transfer stays a jump", !jump.tailCall);
  jump.jump = 16;
  move.unlifted = ["unknown"];
  check();
  assert("partial shuffle cannot prove forwarding", !jump.tailCall);
  move.unlifted = undefined;
  check();
  assert(
    "resolved external shuffle becomes a tail call",
    !!jump.tailCall && jump.callTargetAddr === 16,
  );
}
