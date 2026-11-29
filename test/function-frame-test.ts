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
