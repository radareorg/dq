import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  BlockNode,
  CallExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { ObjectiveCCodeGenerator } from "../src/codegen/ObjectiveCCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
for (const bits of [32, 64]) {
  const names = bits === 32 ? ["r0", "r1", "sp"] : ["x0", "x1", "sp"];
  const r2: any = {
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "A0", reg: names[0] }, {
        role_str: "A1",
        reg: names[1],
      }, { role_str: "SP", reg: names[2] }],
      reg_info: names.map((name, index) => ({
        name,
        size: bits,
        offset: index * bits,
        type_str: "gpr",
      })),
    }),
    analyzeAll: () => {},
    getFunctions:
      () => [{ addr: 4096, name: "apply", size: 4, callconv: "native" }],
    getFunctionSignature: () => ({
      ret: "long",
      reflowExactSignature: true,
      args: [{ name: "transform", type: "long (*)(long)", cc: names[0] }, {
        name: "value",
        type: "long",
        cc: names[1],
      }],
    }),
    getCallConventionRegs: () => ({ ret: names[0], args: names.slice(0, 2) }),
    getFunctionCFG: () => ({
      blocks: [{
        addr: 4096,
        size: 4,
        ops: [{ addr: 4096, size: 4, type: "ret", opcode: "ret", esil: "" }],
        succs: [],
      }],
    }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getStrings: () => [],
  };
  const ir = new IRBuilder(r2).buildIRForFunctionAt(4096)!;
  assert(
    `${bits}-bit public IR builder preserves inline callback spelling and pointer width`,
    ir.args[0].type?.name === "long (*)(long)" &&
      ir.args[0].type?.isPointer === true && ir.args[0].type?.size === bits,
  );
  const range: [number, number] = [4096, 4100];
  const call = new CallExpr(range, "unused", [new VarRefExpr(range, "value")]);
  call.callee = new VarRefExpr(range, "transform");
  const fn = new FunctionNode(
    range,
    "apply",
    {
      name: "apply",
      returnType: new TypeInfo("long", bits),
      parameters: ir.args,
    } as any,
    new BlockNode(range, [new ReturnNode(range, call)]),
  );
  for (
    const [language, generator] of [["C", new CCodeGenerator()], [
      "C++",
      new CPlusPlusCodeGenerator(),
    ], ["Objective-C", new ObjectiveCCodeGenerator()]] as const
  ) {
    const source = generator.generateFunction(fn);
    assert(
      `${bits}-bit ${language} places callback parameter identifier inside declarator`,
      source.includes("long (*transform)(long)") &&
        source.includes("return transform(value);"),
    );
  }
}
