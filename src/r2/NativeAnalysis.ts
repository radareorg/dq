import type {
  DecodedOperandDetails,
  InstructionInfo,
} from "./RadareInterface.ts";

type FunctionRow = [
  addr: number,
  name: string,
  size: number,
  calltype: string,
  attrs: string,
  origin?: string,
  module?: string,
  object?: string,
];
type OperandRow = [
  addr: number,
  size: number,
  bytes: string,
  mnemonic: string,
  type: string,
  delay: number,
  ptrsize: number,
  cond: string,
  immbase: number,
  nword: number,
  opex?: DecodedOperandDetails,
];

declare function __r2dqFunctions(addr?: number): FunctionRow[] | undefined;
declare function __r2dqHasPrototype(name: string): boolean;
declare function __r2dqTypeRows(): string | undefined;
declare function __r2dqEnums():
  | Record<string, Record<string, number>>
  | undefined;
declare function __r2dqOperands(
  addr: number,
  count: number,
): OperandRow[] | undefined;

/** Project only the RAnal fields used by the engine. A missing result asks
 * the client to fall back to the standard command for that request. */
export class NativeAnalysis {
  constructor(private readonly cmd: (command: string) => string) {}

  // Only struct layouts, typedefs and function address links need raw rows.
  typeRows() {
    return __r2dqTypeRows();
  }

  enums() {
    return __r2dqEnums();
  }

  // An absent entry is a definite miss. Leave unusual symbol names and
  // older tfj result formats to the full-table reader.
  functionType(name: string) {
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) return undefined;
    if (!__r2dqHasPrototype(name)) return null;
    try {
      const prototype = JSON.parse(this.cmd("tfj " + name));
      return prototype?.name === name ? prototype : undefined;
    } catch {
      return undefined;
    }
  }

  functions(address?: number) {
    const rows = address === undefined
      ? __r2dqFunctions()
      : __r2dqFunctions(address);
    return rows?.map((
      [addr, name, size, calltype, attrs, origin, module, object],
    ) => ({
      addr,
      name,
      size,
      calltype,
      attrs,
      origin,
      module,
      object,
    }));
  }

  // afij also asks for a filename and a C signature. Only source prototype
  // recovery consumes those fields, and a linked prototype takes priority.
  sourceInfo(addr: number) {
    const at = "0x" + addr.toString(16);
    const file = this.cmd("CLf " + at).trim();
    return file ? { file, signature: this.cmd("afcf @ " + at).trim() } : {};
  }

  operands(addr: number, count: number): InstructionInfo[] | undefined {
    return __r2dqOperands(addr, count)?.map((
      [
        addr,
        size,
        bytes,
        mnemonic,
        type,
        delay,
        ptrsize,
        cond,
        immbase,
        nword,
        opex,
      ],
    ) => ({
      addr,
      size,
      bytes,
      mnemonic,
      type,
      delay,
      opex,
      ptrsize: ptrsize || undefined,
      cond: cond || undefined,
      immbase: immbase || undefined,
      nword: immbase ? nword : undefined,
    }));
  }
}
