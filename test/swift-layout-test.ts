import {
  recoverSwiftInitializer,
  swiftDirectFields,
} from "../src/semantics/SwiftLayout.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import type { CPlusPlusClassFact } from "../src/semantics/CPlusPlusTypes.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
const method = swiftSymbolInfo(
  "_$s5Night0A4RuleV02isA06minute10brightness03wasA0SbSgSi_SdSgSbtF",
)!;
const init = swiftSymbolInfo("_$s5Night0A4RuleVACycfC")!;
const fields = ["trigger", "start", "end", "threshold"].map((name, i) => ({
  name,
  offset: i * 8,
  type:
    ["Night.NightRule.Trigger?", "Swift.Int", "Swift.Int", "Swift.Double"][i],
}));
const facts = [{ name: "Night.NightRule", swiftKind: "struct", fields }, {
  name: "Night.NightRule.Trigger",
  swiftKind: "enum",
  fields: [{ name: "schedule" }, { name: "brightness" }],
}] as CPlusPlusClassFact[];
if (
  swiftDirectFields(method, facts, true)?.map((f) => f.register).join() !==
    "x4,x5,x6,d0"
) throw Error("wrong register banks");
const f = new IRFunction("init", 0);
for (const [i, n] of [2, 1320, 420, 0x3fd0000000000000n].entries()) {
  const reg = new IRRegister(i === 3 ? "d0" : "w" + i, i === 3 ? 64 : 32);
  const imm = new IRConstant(n, reg.size);
  f.addInstruction(
    new IRInstruction(
      i * 4,
      i * 4 + 4,
      IROpcode.Mov,
      [reg, imm],
      new AssignExpression(
        new RegisterExpression(reg),
        new ConstantExpression(imm),
      ),
      undefined,
      i === 3 ? "fmov" : "mov",
    ),
    0,
  );
}
const ret = new IRInstruction(16, 20, IROpcode.Ret);
f.addInstruction(ret, 0);
if (
  !recoverSwiftInitializer(f, init, facts) ||
  !ret.sourceReturn?.toString().includes(
    "trigger: nil, start: 1320, end: 420, threshold: 0.25",
  )
) throw Error("lost aggregate");
fields.push({ name: "applied", offset: 32, type: "Swift.Int" });
if (swiftDirectFields(method, facts, true)) throw Error("oversized layout");
fields.pop();
fields[0].offset = 1;
if (swiftDirectFields(method, facts, true)) throw Error("inconsistent layout");
