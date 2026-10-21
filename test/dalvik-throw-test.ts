import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { countAst } from "../src/ast/AstTraversal.ts";
import { CallExpr, ThrowNode, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  instructionExprs,
  OpaqueValueExpression,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function recover(language: string, disasm: string) {
  const r2: any = {
    getBinLang: () => language,
    getRegisterProfile: () => ({
      alias_info: [
        { role_str: "PC", reg: "ip" },
        { role_str: "SP", reg: "sp" },
        { role_str: "R0", reg: "result" },
      ],
      reg_info: ["ip", "sp", "result", "exception", "v0"].map((name, i) => ({
        name,
        size: 32,
        offset: i * 32,
        type_str: "gpr",
      })),
    }),
    analyzeAll: () => {},
    getFunctions: () => [{ addr: 0x1000, name: "rethrow", size: 2 }],
    getFunctionSignature: () => ({ ret: "void", args: [] }),
    getFunctionCFG: () => ({
      blocks: [{
        addr: 0x1000,
        size: 2,
        succs: [],
        ops: [{
          addr: 0x1000,
          size: 2,
          type: "trap",
          disasm,
          esil: "v0,exception,=,0,v0,TRAP",
        }],
      }],
    }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getCallConventionRegs: () => ({ args: [], ret: "result" }),
  };
  const fn = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
  const inst = fn.entryBlock.instructions[0];
  const ast = new Structurer(r2).structure(fn);
  return { inst, ast };
}

{
  const { inst, ast } = recover("dalvik", "throw v0");
  assert(
    "validated Dalvik throw replaces VM TRAP with its actual exception input",
    !inst.unlifted?.length && inst.expr instanceof OpaqueValueExpression &&
      inst.expr.tag === "throw" && inst.expr.operands.length === 1 &&
      inst.expr.operands[0] instanceof RegisterExpression &&
      inst.expr.operands[0].register.name === "v0",
  );
  assert(
    "public pipeline emits one source throw with the original exception value",
    countAst(
          ast,
          (node) =>
            node instanceof ThrowNode && node.expr instanceof VarRefExpr &&
            node.expr.name === "v0",
        ) === 1 &&
      countAst(
          ast,
          (node) =>
            node instanceof CallExpr && node.callKind === "opaque-effect",
        ) === 0,
  );
}

for (
  const [language, disasm] of [
    ["c", "throw v0"],
    ["dalvik", "throw invalid"],
    ["dalvik", "trap v0"],
  ]
) {
  const { inst, ast } = recover(language, disasm);
  assert(
    `${language} ${disasm} retains the unproven TRAP barrier`,
    !!inst.unlifted?.includes("TRAP") && instructionExprs(inst).some((effect) =>
      effect instanceof UnknownEffectExpression
    ) && countAst(ast, (node) =>
          node instanceof ThrowNode) === 0 &&
      countAst(
          ast,
          (node) =>
            node instanceof CallExpr && node.callKind === "opaque-effect",
        ) === 1,
  );
}
