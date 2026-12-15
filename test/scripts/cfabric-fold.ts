// Exercise the same integer folders used by the decompiler in an AOT executable.
import {
  foldIntegerBinary,
  foldIntegerUnary,
} from "../../src/ir/ConstantFolding.ts";
import { integerSemantics } from "../../src/ir/IntegerSemantics.ts";
import { BinaryOperator } from "../../src/ir/IRTypes.ts";
import { IRConstant, IRRegister, TypeInfo } from "../../src/ir/Operands.ts";

const reg = new IRRegister("x0", 64, TypeInfo.integer(64));
console.log(reg.toString(), reg.size, TypeInfo.float(32).toString());
console.log(TypeInfo.pointer(TypeInfo.integer(32, false)).toString());

const all = new IRConstant(0xffff_ffff_ffff_ffffn, 64);
const one = new IRConstant(1, 64);
const zero = new IRConstant(0, 64);
const high = new IRConstant(0x8000_0000_0000_0000n, 64);
const unsigned = integerSemantics(64);
const signed = integerSemantics(64, true);
console.log(all.toString());
console.log(foldIntegerBinary(BinaryOperator.Add, all, one)?.value);
console.log(foldIntegerBinary(BinaryOperator.Add, all, one, unsigned)?.value);
console.log(foldIntegerBinary(BinaryOperator.Div, all, zero, signed)?.value);
console.log(foldIntegerBinary(BinaryOperator.Lt, high, one, signed)?.value);
console.log(foldIntegerBinary(BinaryOperator.Lt, high, one, unsigned)?.value);
console.log(foldIntegerBinary(BinaryOperator.RotL, high, one, unsigned)?.value);
console.log(
  foldIntegerBinary(BinaryOperator.RotR, one, one, unsigned)?.value.toString(
    16,
  ),
);
console.log(
  foldIntegerBinary(BinaryOperator.Sar, high, one, signed)?.value.toString(16),
);
console.log(foldIntegerUnary("~", one)?.value);
console.log(foldIntegerUnary("!", zero)?.value);
