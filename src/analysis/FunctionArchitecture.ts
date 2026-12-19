import { ArchModel } from "../arch/ArchUtils.ts";
import { type IRFunction, temporaryRegisters } from "../ir/IR.ts";
import { isDynamicConvention } from "../r2/ConventionDatabase.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

// Keep the lifting context with the IR's lifetime, outside serialized IR.
// The same address can be lifted under different profiles or metadata.
const lifted = new WeakMap<IRFunction, ArchModel>();

export function bindFunctionArchitecture(
  fn: IRFunction,
  profile: ArchModel,
): ArchModel {
  const cc = fn.callingConvention;
  const arch = profile.forFunction(cc, isDynamicConvention(cc?.name));
  lifted.set(fn, arch);
  return arch;
}

/** Reuse the resolved roles, including the absence of a convention. Direct
 * users of hand-built IR can supply roles or obtain them from the host. */
export function functionArchitecture(
  fn: IRFunction,
  r2?: Radare2Interface,
): ArchModel {
  const arch = lifted.get(fn)?.copy() ?? ArchModel.fromRadare2(r2).forFunction(
    fn.callingConvention ?? r2?.getCallConventionRegs?.(fn.addr),
    isDynamicConvention(fn.callingConvention?.name),
  );
  arch.setTemporaryRegisters(temporaryRegisters(fn));
  return arch;
}
