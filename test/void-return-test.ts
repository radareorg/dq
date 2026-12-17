import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { recoverVoidReturn } from "../src/semantics/VoidReturn.ts";

const arch = ArchModel.fromRadare2();
function write(reg: string, address: number) {
  return new IRInstruction(
    address,
    address + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(reg, 32)),
      new ConstantExpression(new IRConstant(1, 32)),
    ),
  );
}

// The null-input path skips the cleanup call and shares its epilogue.
function cleanup() {
  const fn = new IRFunction("cleanup", 0);
  fn.returnRegister = "x0";
  fn.addInstruction(new IRInstruction(0, 4, IROpcode.CJmp), 0);
  fn.addInstruction(write("x0", 4), 4);
  const call = new IRInstruction(8, 12, IROpcode.Call);
  call.callTarget = "dispose";
  fn.addInstruction(call, 4);
  fn.addInstruction(
    new IRInstruction(16, 20, IROpcode.Ret, [], undefined, undefined, "ret"),
    16,
  );
  fn.addEdge(0, 4);
  fn.addEdge(0, 16);
  fn.addEdge(4, 16);
  return { fn, call };
}

function check(
  name: string,
  setup: (fixture: ReturnType<typeof cleanup>) => void,
  expectVoid = false,
) {
  const fixture = cleanup();
  setup(fixture);
  const { fn } = fixture;
  recoverVoidReturn(fn, arch, {
    getFunctionType(name) {
      if (name === "dispose") return { ret: "void" };
      if (name === "guess") {
        return { ret: "void", reflowInferredSignature: true };
      }
      if (name === "value") return { ret: "int" };
      return null;
    },
  });
  if ((fn.returnType?.name === "void") !== expectVoid) throw Error(name);
  console.log("PASS " + name);
}

check(
  "a void call clobbers the result before the shared epilogue",
  () => {},
  true,
);
check(
  "a known signature wins",
  ({ fn }) => fn.returnType = TypeInfo.integer(64),
);
check("missing prototype", ({ call }) => call.callTarget = "untyped");
check("guessed prototype", ({ call }) => call.callTarget = "guess");
check("value-returning callee", ({ call }) => call.callTarget = "value");
check("conditional call", ({ call }) => call.conditionalCall = true);
check(
  "preserved result register",
  ({ call }) =>
    call.callStorage = { argumentRegisters: [], preservedRegisters: ["x0"] },
);
check(
  "explicit result on the other path",
  ({ fn }) => fn.entryBlock.instructions.unshift(write("w0", 0)),
);
for (const reg of ["w0", "d0", "s0"]) {
  check(
    "result after cleanup in " + reg,
    ({ fn }) => fn.addInstruction(write(reg, 12), 4),
  );
}
check("opaque instruction after cleanup", ({ fn }) => {
  const unknown = write("x1", 12);
  unknown.unlifted = ["unknown"];
  fn.addInstruction(unknown, 4);
});
check("a return without any calls retains identity semantics", ({ fn }) => {
  fn.basicBlocks.get(4)!.instructions.length = 0;
});
