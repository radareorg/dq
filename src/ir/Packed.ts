// Fixed-width packed integer operations. Lanes are numbered from the least
// significant word. All inputs are sampled before any destination changes.
// A memory input still needs a proof of immutability before constant folding.
export type PackedInput =
  | { kind: "register"; name: string }
  | { kind: "load"; base?: string; offset: number }
  | { kind: "zero" };

export type PackedBinary =
  | "add"
  | "subtract"
  | "xor"
  | "and"
  | "or"
  | "andNot"
  | "equal"
  | "greaterSigned"
  | "greaterUnsigned";

// Four 32-bit words. Short operations clear the remaining destination lanes.
// A permutation indexes the concatenated sources in units of elementBits.
export type IRPackedOperation =
  & { dst: string }
  & (
    | { kind: "copy" | "reduceAdd"; source: PackedInput }
    | { kind: "broadcast"; value: string | number }
    | {
      kind: "insert";
      source: string;
      word: number;
      bits: 32 | 64;
      preserve: boolean;
    }
    | { kind: "extract"; source: PackedInput; bits: 32 | 64 }
    | {
      kind: "permute";
      sources: PackedInput[];
      elementBits: 16 | 32;
      indices: number[];
    }
    | {
      kind: "binary";
      operation: PackedBinary;
      left: PackedInput;
      right: PackedInput;
      words: 2 | 4;
    }
    | {
      kind: "select";
      mask: PackedInput;
      whenSet: PackedInput;
      whenClear: PackedInput;
    }
    | {
      kind: "shiftBySignedBytes";
      value: PackedInput;
      counts: PackedInput;
      arithmetic: boolean;
    }
    | { kind: "shiftRightSigned"; value: PackedInput; countLow64: PackedInput }
  );
