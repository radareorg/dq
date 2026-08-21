import { TypeInfo } from "../ir/IR.ts";

export interface ParameterTypeFact {
  name: string;
  type: TypeInfo;
  ref?: string;
}

/** True when r2 only supplied the auto `argN` ABI-width display type. */
export function isAbiWidthFallbackParameter(
  arg: ParameterTypeFact,
  registerBitWidth: (name: string) => number,
): boolean {
  if (!/^arg\d+$/i.test(arg.name)) return false;
  const match = arg.type?.name?.match(/^u?int(8|16|32|64|128)_t$/);
  if (!match) return false;
  return arg.ref ? registerBitWidth(arg.ref) === Number(match[1]) : true;
}
