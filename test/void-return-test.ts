import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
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
  fn.addInstruction(new IRInstruction(4, 8, IROpcode.CJmp), 0);
  fn.addInstruction(write("x0", 8), 8);
  const call = new IRInstruction(12, 16, IROpcode.Call);
  call.callTarget = "dispose";
  fn.addInstruction(call, 8);
  fn.addInstruction(
    new IRInstruction(20, 24, IROpcode.Ret, [], undefined, undefined, "ret"),
    20,
  );
  fn.addEdge(0, 8);
  fn.addEdge(0, 20);
  fn.addEdge(8, 20);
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
      if (name === "dispose") {
        return { ret: "void", args: [{ type: "void *", loc: "x0" }] };
      }
      if (name === "notify") return { ret: "void" };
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
    ({ fn }) => fn.addInstruction(write(reg, 16), 8),
  );
}
check("opaque instruction after cleanup", ({ fn }) => {
  const unknown = write("x1", 16);
  unknown.unlifted = ["unknown"];
  fn.addInstruction(unknown, 8);
});
check("a return without any calls retains identity semantics", ({ fn }) => {
  fn.basicBlocks.get(8)!.instructions.length = 0;
});

function guarded({ fn, call }: ReturnType<typeof cleanup>) {
  const x0 = new IRRegister("x0", 64);
  const load = new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(x0),
      new MemoryExpression(new IRMemoryRef(x0, 0, undefined, 1, 64)),
    ),
  );
  const branch = new IRInstruction(
    4,
    8,
    IROpcode.CJmp,
    [x0],
    undefined,
    undefined,
    "cbz",
  );
  branch.jump = 20;
  branch.fail = 8;
  fn.entryBlock.instructions = [load, branch];
  call.addr = 8;
  call.endAddr = 12;
  fn.basicBlocks.get(8)!.instructions = [call];
  call.callStorage = { argumentRegisters: ["x0"] };
  return branch;
}
check("a guarded pointer load supplies the cleanup argument", guarded, true);
check("a test on another register does not guard the result", (fixture) => {
  guarded(fixture).operands = [new IRRegister("x1", 64)];
});
check("a guarded preload needs a pointer parameter", (fixture) => {
  guarded(fixture);
  fixture.call.callTarget = "notify";
});
check("a guarded preload cannot hide another result", (fixture) => {
  guarded(fixture);
  fixture.fn.entryBlock.instructions.unshift(write("d0", 0));
});
check("a guarded value call can return a result", (fixture) => {
  guarded(fixture);
  fixture.call.callTarget = "value";
});
