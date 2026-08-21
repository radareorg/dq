// test/small-string-coalesce-test.ts
// Swift/Rust small strings over 8 bytes are built from two 64-bit immediates:
// a low half (8 payload bytes) and a high half whose top byte is the
// discriminator (0xE0|len). IRBuilder.coalesceSmallStringHalves pairs them so
// both constants read as the full literal instead of two fragments.

export {};

const { IRBuilder } = await import("../src/analysis/IRBuilder.ts");
const {
  IRFunction,
  IRBasicBlock,
  IRInstruction,
  IRConstant,
  IRRegister,
  BinaryOpExpression,
  ConstantExpression,
  RegisterExpression,
  AssignExpression,
  IROpcode,
} = await import("../src/ir/IR.ts");
const { BinaryOperator } = await import("../src/ir/IRTypes.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// Build one `reg = const` instruction whose constant already carries the
// per-half decoded comment (the state after IRBuilder's constant folding).
function halfInst(
  addr: number,
  reg: string,
  value: bigint,
  ascii: string,
): any {
  const c = new IRConstant(value, 64);
  (c as any).asciiString = ascii;
  const assign = new AssignExpression(
    new RegisterExpression(new IRRegister(reg, 64)),
    new ConstantExpression(c),
  );
  const inst = new IRInstruction(addr, addr + 4, IROpcode.Assign, [], assign);
  return { inst, constant: c };
}

function makeFn(...insts: any[]): any {
  const fn = new IRFunction("t", 0x1000);
  const bb: any = new IRBasicBlock(0x1000);
  for (const i of insts) bb.addInstruction(i.inst);
  fn.basicBlocks.set(0x1000, bb);
  fn.entryBlock = bb;
  return fn;
}

const coalesce = (fn: any) =>
  (new IRBuilder({} as any) as any).coalesceSmallStringHalves(fn);
const postProcess = (fn: any) =>
  (new IRBuilder({} as any) as any).postProcessIR(fn);

// movk is generic AArch64 constant materialization, not a Swift ABI rule.
// Exercise the live IR post-processing path that feeds small-string recovery.
{
  const w8 = () => new RegisterExpression(new IRRegister("w8", 32));
  const initial = {
    inst: new IRInstruction(
      0x0ff0,
      0x0ff4,
      IROpcode.Assign,
      [],
      new AssignExpression(
        w8(),
        new ConstantExpression(new IRConstant(0x6962, 32)),
      ),
    ),
  };
  const insertLane = {
    inst: new IRInstruction(
      0x0ff4,
      0x0ff8,
      IROpcode.Assign,
      [],
      new AssignExpression(
        w8(),
        new BinaryOpExpression(
          BinaryOperator.Or,
          new BinaryOpExpression(
            BinaryOperator.And,
            w8(),
            new ConstantExpression(
              new IRConstant(0xffff_ffff_0000_ffffn, 64),
            ),
          ),
          new ConstantExpression(new IRConstant(0x67_0000, 64)),
        ),
      ),
    ),
  };
  postProcess(makeFn(initial, insertLane));
  const folded = (insertLane.inst.expr as any).src;
  assert(
    "live IR folding reconstructs an AArch64 mov/movk constant",
    folded instanceof ConstantExpression &&
      BigInt(folded.constant.value) === 0x676962n &&
      folded.constant.asciiString === "big",
  );
}

// "password123" (11 chars): low = "password", high = "123" + 0xEB (0xE0|11).
const HIGH = 0xeb00000000333231n; // "123" tail with discriminator
const LOW = 0x6472_6f77_7373_6170n; // "password"

// -- pairs adjacent halves into the full literal -----------------------------
{
  const hi = halfInst(0x1000, "x21", HIGH, "123");
  const lo = halfInst(0x1008, "x22", LOW, "password");
  coalesce(makeFn(hi, lo));
  assert(
    "high half becomes full string",
    hi.constant.asciiString === "password123",
  );
  assert(
    "low half becomes full string",
    lo.constant.asciiString === "password123",
  );
}

// -- order-independent (low before high) -------------------------------------
{
  const lo = halfInst(0x1000, "x22", LOW, "password");
  const hi = halfInst(0x1008, "x21", HIGH, "123");
  coalesce(makeFn(lo, hi));
  assert(
    "pairs regardless of emission order",
    hi.constant.asciiString === "password123",
  );
}

// -- length mismatch is not paired -------------------------------------------
{
  // Discriminator claims len 11 (needs a 3-char tail) but payload is 2 chars.
  const badHi = halfInst(0x1000, "x21", 0xeb00000000003231n, "12");
  const lo = halfInst(0x1008, "x22", LOW, "password");
  coalesce(makeFn(badHi, lo));
  assert(
    "mismatched tail length is left alone",
    badHi.constant.asciiString === "12",
  );
  assert("its sibling is left alone", lo.constant.asciiString === "password");
}

// -- a lone high half stays a fragment ---------------------------------------
{
  const hi = halfInst(0x1000, "x21", HIGH, "123");
  coalesce(makeFn(hi));
  assert("no low half means no coalesce", hi.constant.asciiString === "123");
}

console.log("small-string-coalesce: all assertions passed");
