import {
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  IRExpression,
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { sameIRValue } from "../src/ir/ValueEquality.ts";

function check(name: string, a: IRExpression, b: IRExpression, equal = false) {
  if (sameIRValue(a, b) !== equal || sameIRValue(b, a) !== equal) {
    throw Error(name);
  }
  console.log(`PASS ${name}`);
}

const constant = (n: number) => new ConstantExpression(new IRConstant(n, 64));
check("floating zero retains its sign", constant(0), constant(-0));
check("two negative zeros agree", constant(-0), constant(-0), true);
check("NaN values agree", constant(NaN), constant(NaN), true);
check("NaN differs from zero", constant(NaN), constant(0));
const bigZero = () => new ConstantExpression(new IRConstant(0n, 64));
check("bigint zero agrees with itself", bigZero(), bigZero(), true);
check("number and bigint remain distinct", constant(0), bigZero());
const read = (at?: number) => {
  const reg = new IRRegister("input", 64);
  reg.readAt = at;
  return reg;
};
const load = (at?: number) =>
  new MemoryExpression(new IRMemoryRef(read(), 4, read(at), 8, 64));
const nested = (at: number) =>
  new ConditionalExpression(
    new RegisterExpression(read()),
    new ConversionExpression(
      "extend",
      new UnaryOpExpression("-", load(at)),
      constant(8),
    ),
    constant(1),
  );
check("independent copies of a nested value agree", nested(0), nested(0), true);
check("a frozen index retains its read site", nested(0), nested(4));
const temporary = read();
temporary.temporary = true;
check(
  "temporary and machine storage differ",
  new RegisterExpression(temporary),
  new RegisterExpression(read()),
);
const narrowAddress = load();
narrowAddress.memref.address = { bits: 32, unit: "bytes" };
check("address arithmetic width matters", narrowAddress, load());
const signedIndex = load();
signedIndex.memref.indexSignedBits = 32;
check("index sign extension matters", signedIndex, load());

const shift = (signed: boolean, bits: number) =>
  new BinaryOpExpression(
    ">>",
    constant(255),
    constant(3),
    integerSemantics(64, signed, bits),
  );
check("signedness matters", shift(true, 32), shift(false, 32));
check("operand width matters", shift(true, 32), shift(true, 64));
const first = constant(12), second = constant(48);
first.constant.resolvedString = second.constant.resolvedString = "same";
check("equal rendered strings do not identify their addresses", first, second);
const hinted = constant(10);
hinted.constant.integerFormat = { bits: 64, base: 16 };
hinted.toString = () => {
  throw Error("comparison tried to print a value");
};
check("display hints do not change a value", hinted, constant(10), true);
check(
  "unknown inputs require identity",
  new UnknownValueExpression("missing", 0),
  new UnknownValueExpression("missing", 0),
);
check(
  "identical descriptions can represent separate allocations",
  new OpaqueValueExpression("allocate", "Item"),
  new OpaqueValueExpression("allocate", "Item"),
);

// Each use shares its input. Expanding this as a tree would visit 2^40 leaves.
function shared(value: IRExpression) {
  for (let i = 0; i < 40; i++) {
    value = new BinaryOpExpression("+", value, value);
  }
  return value;
}
check(
  "shared subexpressions compare by value",
  shared(constant(1)),
  shared(constant(1)),
  true,
);
check(
  "sharing cannot hide a different input",
  shared(constant(1)),
  shared(constant(2)),
);
