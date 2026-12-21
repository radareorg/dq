import { pageAddress } from "./AArch64.ts";
import {
  armArithmetic,
  integerTerm,
  logicalMask,
  operations,
} from "./IntegerIR.ts";
import { bv, inputs, view } from "./Machine.ts";

export const registers = [...inputs, "sp"];
const alias = (s: string) => s === "fp" ? "x29" : s === "lr" ? "x30" : s;
function requireForm(ok: boolean) {
  if (!ok) throw Error("unsupported ESIL effect or destination");
}

function operand(s: string): string {
  if (/^(0x[0-9a-f]{1,16}|-?[0-9]{1,20})$/i.test(s)) return bv(BigInt(s), 64);
  if (s === "xzr" || s === "wzr") return bv(0, 64);
  if (registers.includes(s)) return s;
  if (/^w([0-9]|[12][0-9]|30)$/.test(s)) {
    return `((_ zero_extend 32) ${view("x" + s.slice(1), 32)})`;
  }
  throw Error("unsupported ESIL operand");
}

// A constant LSL is multiplication modulo the destination width.
function scaled(value: string, shift: number, bits: number) {
  requireForm(Number.isInteger(shift) && shift >= 0 && shift < bits);
  return `(bvmul ${value} ${bv(1n << BigInt(shift), bits)})`;
}

// ESIL pops the left operand first. Only these modular operators commute
// with truncating to the low word at the final assignment.
function expression(tokens: string[]) {
  const stack: string[] = [];
  for (const t of tokens) {
    const op = operations.get(t);
    if (!op) stack.push(operand(t));
    else {
      requireForm(stack.length >= 2);
      stack.push(`(${op} ${stack.pop()} ${stack.pop()})`);
    }
  }
  requireForm(stack.length === 1);
  return stack[0];
}

function destination(tokens: string[], rd: number, bits: number) {
  const dst = bits === 64 ? registers[rd] : "w" + rd;
  if (bits === 32) {
    requireForm(
      rd !== 31 && tokens.splice(-3).join(",") === dst + ",x" + rd + ",=",
    );
  }
  requireForm(tokens.splice(-2).join(",") === dst + ",=");
}

// Match the exact Boolean form on arbitrary incoming NZCV bits.
const conditions = [
  "zf",
  "zf,!",
  "cf",
  "cf,!",
  "nf",
  "nf,!",
  "vf",
  "vf,!",
  "cf,zf,!,&",
  "cf,!,zf,|",
  "nf,vf,^,!",
  "nf,vf,^",
  "zf,!,nf,vf,^,!,&",
  "zf,nf,vf,^,|",
];

// The ESIL comparison template sets Z from equality, N from the sign of
// the difference, C from inverted borrow and V from (a^b)&(a^(a-b)).
// Matching all uses of both operands keeps the four flag updates coupled.
function comparison(
  word: number,
  tokens: string[],
  bits: number,
  immediate?: number,
): Effect {
  const [right, left] = tokens;
  const sign = bits - 1;
  const rn = (word >>> 5) & 31, rm = (word >>> 16) & 31;
  const name = (i: number) => (bits === 64 ? "x" : "w") + (i === 31 ? "zr" : i);
  requireForm(
    left === (immediate !== undefined && rn === 31 ? "sp" : name(rn)) &&
      (rn !== 31 || immediate === undefined || bits === 64),
  );
  requireForm(
    tokens.join(",") ===
      `${right},${left},==,$z,zf,:=,${sign},$s,nf,:=,${bits},$b,!,cf,:=,${sign},${right},${left},^,${right},${left},-,${left},^,&,>>,1,&,vf,:=`,
  );
  if (immediate !== undefined) {
    requireForm(
      /^(0x[0-9a-f]+|[0-9]+)$/i.test(right) &&
        BigInt(right) < (1n << BigInt(bits)),
    );
  } else requireForm(right === name(rm));
  const expected = immediate === undefined
    ? operand(name(rm))
    : bv(immediate, 64);
  return { kind: "flags", equal: `(= ${expected} ${operand(right)})` };
}

// CMN sets NZCV as an addition. ESIL compares a against -b, leaving
// old=a and cur=a-(-b). Its overflow primitive XORs the carries into
// and out of the sign bit. Compare that with the signed addition rule.
function additionFlags(
  word: number,
  tokens: string[],
  bits: number,
  immediate?: number,
): Effect {
  const rn = (word >>> 5) & 31, rm = (word >>> 16) & 31, sign = bits - 1;
  const name = (i: number) => (bits === 64 ? "x" : "w") + (i === 31 ? "zr" : i);
  const left = rn === 31 && immediate !== undefined ? "sp" : name(rn);
  requireForm(left !== "sp" || bits === 64);
  const split = tokens.indexOf("-1");
  requireForm(
    split > 0 &&
      tokens.slice(split).join(",") ===
        `-1,*,${left},==,$z,zf,:=,${sign},$s,nf,:=,${sign},$c,cf,:=,${sign},$o,vf,:=`,
  );
  const a = view(operand(left), bits);
  const b = immediate === undefined
    ? view(operand(name(rm)), bits)
    : bv(immediate, bits);
  let src: string;
  if (split === 3 && tokens[0] === "12" && tokens[2] === "<<") {
    src = scaled(view(operand(tokens[1]), bits), 12, bits);
  } else {
    requireForm(split === 1);
    src = view(operand(tokens[0]), bits);
  }
  const sum = `(bvadd ${a} ${b})`;
  const cur = `(bvsub ${a} (bvsub ${bv(0, bits)} ${src}))`;
  const carry = `(bvult ${cur} ${a})`;
  const intoSign = `(bvult ${view(cur, sign)} ${view(a, sign)})`;
  const negative = (v: string) => `(bvslt ${v} ${bv(0, bits)})`;
  const overflow = `(and (= ${negative(a)} ${negative(b)}) (not (= ${
    negative(a)
  } ${negative(sum)})))`;
  // Only flags are observable. Different sums can set the same flags.
  const zero = (v: string) => `(= ${v} ${bv(0, bits)})`;
  const nz = `(and (= ${negative(sum)} ${negative(cur)}) (= ${zero(sum)} ${
    zero(cur)
  }))`;
  return {
    kind: "flags",
    equal:
      `(and ${nz} (and (= (bvult ${sum} ${b}) ${carry}) (= ${overflow} (not (= ${carry} ${intoSign})))))`,
  };
}

// Integer stack pair templates. With SP as base neither transfer
// can overwrite the address register. The second event follows the first by one register width.
function stackPair(word: number, tokens: string[]): Effect {
  const mode = (word >>> 23) & 3, load = !!(word & 0x400000);
  const first = word & 31, second = (word >>> 10) & 31;
  requireForm(first !== 31 && second !== 31 && (!load || first !== second));
  const size = word >>> 31 ? 8 : 4;
  const reg = (i: number) => (size === 8 ? "x" : "w") + i;
  const a = reg(first), b = reg(second);
  if (load && size === 4) {
    // Offset LDP commits the second register first. Post-index LDP
    // writes registers in address order. Both must clear the upper halves.
    const order = mode === 2 ? [second, first] : [first, second];
    const extensions = order.map((i) => `w${i},x${i},=`).join(",");
    requireForm(tokens.splice(-6).join(",") === extensions);
  }
  const offset = ((word << 10) >> 25) * size;
  const amount = mode === 1
    ? tokens[tokens.length - 3]
    : tokens[mode === 2 && !load ? 1 : 0];
  requireForm(/^[0-9]{1,4}$/.test(amount));
  const op = offset < 0 ? "-" : "+";
  const base = `${amount},sp,${op}`;
  let template;
  if (mode === 2) {
    template = load
      ? `${base},[${size}],${size},${base},+,[${size}],${b},=,${a},=`
      : `${a},${base},=[${size}],${b},${base},${size},+,=[${size}]`;
  } else if (mode === 3 && !load) {
    template = `${base}=,${a},sp,=[${size}],${b},sp,${size},+,=[${size}]`;
  } else if (mode === 1 && load) {
    template = `sp,[${size}],${a},=,sp,${size},+,[${size}],${b},=,${base}=`;
  }
  requireForm(template === tokens.join(","));
  return {
    kind: load ? "load" : "store",
    equal: `(= ${bv(Math.abs(offset), 64)} ${operand(amount)})`,
  };
}

export interface Effect {
  kind:
    | "flags"
    | "register"
    | "register+flags"
    | "load"
    | "store"
    | "branch"
    | "indirect"
    | "call"
    | "return";
  equal: string;
  jump?: number;
  fail?: number;
}

export function localEffect(word: number, pc: number, esil: string): Effect {
  if (!esil || esil.length > 512) throw Error("missing or oversized ESIL");
  const tokens = esil.split(",").map(alias);
  const rd = word & 31, rn = (word >>> 5) & 31;
  const bits = word >>> 31 ? 64 : 32;
  const equal = (a: string, b: string) => `(= ${a} ${b})`;
  if ((word & 0x7f80001f) === 0x7200001f) {
    // TST immediate: the mask determines every observable N/Z result.
    // C and V must both be cleared, even when the input is zero.
    const mask = tokens[1], source = tokens[2];
    requireForm(
      rn !== 31 && source === (bits === 64 ? "x" : "w") + rn &&
        tokens.join(",") ===
          `0,${mask},${source},&,==,${
            bits - 1
          },$s,nf,:=,$z,zf,:=,0,cf,:=,0,vf,:=`,
    );
    requireForm(
      /^(0x[0-9a-f]+|[0-9]+)$/i.test(mask) &&
        BigInt(mask) < (1n << BigInt(bits)),
    );
    return {
      kind: "flags",
      equal: equal(bv(logicalMask(word), 64), operand(mask)),
    };
  }
  if ((word & 0x3fe00410) === 0x3a400000 && rn !== 31) {
    // CCMP and CCMN replace PSTATE.NZCV on the false arm.
    const start = tokens.indexOf("?{"), otherwise = tokens.indexOf("}{");
    requireForm(
      start > 0 && otherwise > start &&
        tokens.slice(0, start).join(",") === conditions[(word >>> 12) & 15] &&
        tokens.slice(otherwise + 1).join(",") ===
          `pstate,1,28,1,<<,-,&,28,${word & 15},<<,|,pstate,:=,}`,
    );
    const flags = word & 0x40000000 ? comparison : additionFlags;
    return flags(
      word,
      tokens.slice(start + 1, otherwise),
      bits,
      word & 0x800 ? (word >>> 16) & 31 : undefined,
    );
  }
  // SBFM Xd,Xn,#shift,#63 is the 64-bit ASR immediate alias.
  if (((word & 0xffc0fc00) >>> 0) === 0x9340fc00 && rd !== 31 && rn !== 31) {
    destination(tokens, rd, 64);
    requireForm(
      tokens.length === 3 && tokens[2] === "ASR" &&
        tokens[1] === registers[rn] && /^[0-9]{1,2}$/.test(tokens[0]) &&
        Number(tokens[0]) < 64,
    );
    return {
      kind: "register",
      equal: equal(bv((word >>> 16) & 63, 64), operand(tokens[0])),
    };
  }
  const cmpImmediate = (word & 0x3f80001f) === 0x3100001f;
  if (cmpImmediate || (word & 0x3fe0fc1f) === 0x2b00001f) {
    const flags = word & 0x40000000 ? comparison : additionFlags;
    return flags(
      word,
      tokens,
      bits,
      cmpImmediate
        ? ((word >>> 10) & 4095) * (word & 0x400000 ? 4096 : 1)
        : undefined,
    );
  }

  const subImm = (word & 0x7f800000) === 0x71000000;
  if (rd !== 31 && (subImm || (word & 0x7fe0fc00) === 0x6b000000)) {
    // SUBS writes the same flags as CMP, then commits the difference.
    // The full expression must reuse precisely the two compared inputs.
    destination(tokens, rd, bits);
    const result = tokens.splice(-3);
    requireForm(
      result.length === 3 && result[0] === tokens[0] &&
        result[1] === tokens[1] && result[2] === "-",
    );
    const flags = comparison(
      word,
      tokens,
      bits,
      subImm
        ? ((word >>> 10) & 4095) * (word & 0x400000 ? 4096 : 1)
        : undefined,
    );
    return { kind: "register+flags", equal: flags.equal };
  }
  const increment = (word & 0x7fe00c00) === 0x1a800400 &&
    rn === ((word >>> 16) & 31) && rn !== 31;
  if (rd !== 31 && increment) {
    destination(tokens, rd, bits);
    const cond = ((word >>> 12) & 15) ^ 1;
    const tail = tokens.splice(-7);
    requireForm(
      tokens.join(",") === conditions[cond] && tail[0] === "?{" &&
        tail[3] === "+" && tail[4] === "}{" && tail[6] === "}",
    );
    const base = view(registers[rn], bits);
    const yes = equal(
      `(bvadd ${base} ${bv(1, bits)})`,
      view(expression(tail.slice(1, 4)), bits),
    );
    const no = equal(base, view(operand(tail[5]), bits));
    return { kind: "register", equal: `(and ${yes} ${no})` };
  }

  const set = (word & 0x7fff0fe0) === 0x1a9f07e0;
  if (rd !== 31 && (set || (word & 0x7fe00c00) === 0x1a800000)) {
    destination(tokens, rd, bits);
    const cond = ((word >>> 12) & 15) ^ (set ? 1 : 0);
    const tail = tokens.splice(-5);
    requireForm(
      tokens.join(",") === conditions[cond] && tail[0] === "?{" &&
        tail[2] === "}{" && tail[4] === "}",
    );
    // Both arms are reachable for every supported incoming condition.
    const arm = (i: number) =>
      i === 31 ? bv(0, bits) : view(registers[i], bits);
    const yes = equal(
      set ? bv(1, bits) : arm(rn),
      view(operand(tail[1]), bits),
    );
    const no = equal(
      set ? bv(0, bits) : arm((word >>> 16) & 31),
      view(operand(tail[3]), bits),
    );
    return { kind: "register", equal: `(and ${yes} ${no})` };
  }
  if ((word & 0x1f000000) === 0x10000000 && rd !== 31) {
    // ADR and ADRP always write X registers. Bit 31 selects the scale.
    destination(tokens, rd, 64);
    const offset = ((word << 8) >> 13) * 4 + ((word >>> 29) & 3);
    const expected = word >>> 31
      ? pageAddress(word, pc)
      : bv(BigInt(pc) + BigInt(offset), 64);
    return { kind: "register", equal: equal(expected, expression(tokens)) };
  }
  const rm = (word >>> 16) & 31;
  const shift = (word >>> 10) & 63;
  if ((word & 0x3fe00000) === 0x0b000000 && shift && rd !== 31) {
    destination(tokens, rd, bits);
    const op = word & 0x40000000 ? "bvsub" : "bvadd";
    requireForm(
      tokens.length === 5 && tokens[2] === "<<" &&
        operations.get(tokens[4]) === op && /^[0-9]{1,2}$/.test(tokens[0]),
    );
    const read = (i: number) =>
      i === 31 ? bv(0, bits) : view(registers[i], bits);
    const expected = `(${op} ${read(rn)} ${scaled(read(rm), shift, bits)})`;
    const actual = `(${op} ${view(operand(tokens[3]), bits)} ${
      scaled(view(operand(tokens[1]), bits), Number(tokens[0]), bits)
    })`;
    return { kind: "register", equal: equal(expected, actual) };
  }
  const write = armArithmetic(word);
  if (write) {
    if (write.destination === null) throw Error("discarded register write");
    destination(tokens, rd, bits);
    return {
      kind: "register",
      equal: equal(
        integerTerm(write.value, registers),
        view(expression(tokens), bits),
      ),
    };
  }
  if ((word & 0x7e0003e0) === 0x280003e0) {
    return stackPair(word, tokens);
  }
  // LDRSW sign-extends exactly four bytes. Require both the source
  // width and the extension, then compare the two effective addresses.
  const unsignedOffset = ((word & 0xffc00000) >>> 0) === 0xb9800000;
  if (unsignedOffset || ((word & 0xffe0ec00) >>> 0) === 0xb8a06800) {
    requireForm(rd !== 31 && tokens.shift() === "32");
    destination(tokens, rd, 64);
    requireForm(tokens.splice(-2).join(",") === "[4],~");
    let offset, actual;
    if (unsignedOffset) {
      requireForm(tokens.splice(-3).join(",") === "DUP,tmp,=");
      offset = bv(((word >>> 10) & 4095) * 4, 64);
      actual = expression(tokens);
    } else {
      const index = rm === 31 ? bv(0, 64) : registers[rm];
      offset = word & 0x1000 ? scaled(index, 2, 64) : index;
      if (tokens.length === 5) {
        requireForm(
          tokens[3] === "<<" && tokens[4] === "+" &&
            /^[0-9]{1,2}$/.test(tokens[1]),
        );
        actual = `(bvadd ${operand(tokens[0])} ${
          scaled(operand(tokens[2]), Number(tokens[1]), 64)
        })`;
      } else actual = expression(tokens);
    }
    return {
      kind: "load",
      equal: equal(`(bvadd ${registers[rn]} ${offset})`, actual),
    };
  }
  // Compare a single memory event. tmp is ESIL scratch, not architectural state.
  const unscaled = (word & 0x3fa00c00) === 0x38000000;
  if (unscaled || (word & 0x3f800000) === 0x39000000) {
    const size = 1 << (word >>> 30), load = !!(word & 0x400000);
    const address = `(bvadd ${registers[rn]} ${
      bv(unscaled ? (word << 11) >> 23 : ((word >>> 10) & 4095) * size, 64)
    })`;
    if (load) {
      requireForm(rd !== 31);
      destination(tokens, rd, size === 8 ? 64 : 32);
    }
    requireForm(
      tokens.splice(-4).join(",") === `DUP,tmp,=,${load ? "" : "="}[${size}]`,
    );
    const value = load ? undefined : operand(tokens.shift() ?? "");
    const same = equal(address, expression(tokens));
    if (!value) return { kind: "load", equal: same };
    const source = rd === 31 ? bv(0, 64) : registers[rd];
    return {
      kind: "store",
      equal: `(and ${same} ${
        equal(view(source, size * 8), view(value, size * 8))
      })`,
    };
  }
  if (((word & 0xfffffc1f) >>> 0) === 0xd61f0000 && rn !== 31) {
    requireForm(tokens.length === 3 && tokens.slice(1).join(",") === "pc,:=");
    return {
      kind: "indirect",
      equal: equal(registers[rn], operand(tokens[0])),
    };
  }
  if (word === 0xd65f03c0) {
    requireForm(tokens.join(",") === "x30,pc,:=");
    return { kind: "return", equal: "true" };
  }
  if ((word & 0x7c000000) === 0x14000000) {
    const jump = pc + ((word << 6) >> 4);
    const call = !!(word >>> 31);
    if (call) requireForm(tokens.splice(0, 3).join(",") === "pc,x30,:=");
    requireForm(tokens.length === 3 && tokens.slice(1).join(",") === "pc,:=");
    return {
      kind: call ? "call" : "branch",
      jump,
      equal: equal(bv(jump, 64), operand(tokens[0])),
    };
  }
  if ((word & 0x7e000000) === 0x36000000) {
    const bit = ((word >>> 31) * 32) + ((word >>> 19) & 31);
    const jump = pc + (((word << 13) >> 18) * 4);
    const suffix = tokens.splice(-5);
    if (!(word & 0x1000000)) requireForm(tokens.pop() === "!");
    requireForm(
      tokens.length === 5 && tokens[0] === String(bit) && tokens[1] === "1" &&
        tokens[2] === "<<" && tokens[4] === "&" && suffix[0] === "?{" &&
        suffix.slice(2).join(",") === "pc,:=,}",
    );
    const select = (v: string) => `(bvand ${v} ${bv(1n << BigInt(bit), 64)})`;
    const predicate = equal(
      select(rd === 31 ? bv(0, 64) : registers[rd]),
      select(operand(tokens[3])),
    );
    return {
      kind: "branch",
      jump,
      fail: pc + 4,
      equal: `(and ${predicate} ${equal(bv(jump, 64), operand(suffix[1]))})`,
    };
  }
  if ((word & 0x7e000000) === 0x34000000) {
    const jump = pc + (((word << 8) >> 13) * 4);
    const nonzero = !!(word & 0x1000000);
    const source = operand(tokens.shift() ?? "");
    if (!nonzero) requireForm(tokens.shift() === "!");
    requireForm(
      tokens.length === 5 && tokens[0] === "?{" &&
        tokens.slice(2).join(",") === "pc,:=,}",
    );
    const expected = rd === 31 ? bv(0, bits) : view(registers[rd], bits);
    const predicate = equal(
      equal(source, bv(0, 64)),
      equal(expected, bv(0, bits)),
    );
    return {
      kind: "branch",
      jump,
      fail: pc + 4,
      equal: `(and ${predicate} ${equal(bv(jump, 64), operand(tokens[1]))})`,
    };
  }
  if ((word & 0xff000010) >>> 0 === 0x54000000) {
    const jump = pc + (((word << 8) >> 13) * 4);
    const suffix = tokens.splice(-5);
    requireForm(
      tokens.join(",") === conditions[word & 15] && suffix[0] === "?{" &&
        suffix.slice(2).join(",") === "pc,:=,}",
    );
    return {
      kind: "branch",
      jump,
      fail: pc + 4,
      equal: equal(bv(jump, 64), operand(suffix[1])),
    };
  }
  throw Error("unsupported instruction");
}
