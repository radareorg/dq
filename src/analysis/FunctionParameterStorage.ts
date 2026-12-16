import type { VariableReference } from "../r2/RadareInterface.ts";
import { ArchModel } from "../arch/ArchUtils.ts";

/** Minimal parameter shape shared by IR facts and structured signatures. */
export interface LocatedFunctionParameter<T = unknown> {
  name: string;
  type?: T;
  /** Structured-signature spelling of the entry location. */
  storage?: VariableReference;
  /** IR/radare2 spelling of the same entry location. */
  ref?: VariableReference;
}

function parameterLocations(
  parameter: LocatedFunctionParameter,
): string[] {
  const locations: string[] = [];
  if (typeof parameter.storage === "string" && parameter.storage) {
    locations.push(parameter.storage);
  }
  if (
    typeof parameter.ref === "string" && parameter.ref &&
    !locations.includes(parameter.ref)
  ) {
    locations.push(parameter.ref);
  }
  return locations;
}

/**
 * Resolve the source parameter carried by a register at function entry.
 *
 * Explicit storage wins over source-order/ABI position. This matters for
 * ABIs with independent register banks: on AArch64, for example, a jfloat in
 * s0 does not consume x5, so the following integer parameter can still live
 * in x5 even though it is later in the source parameter list.
 */
export function functionParameterIndexForRegister(
  parameters: ReadonlyArray<LocatedFunctionParameter>,
  register: string | undefined,
  arch: ArchModel,
  abiRegisters: readonly string[] = arch.getArgumentRegisters(),
): number {
  if (!register) return -1;

  const stored = parameters.findIndex((parameter) =>
    parameterLocations(parameter).some((location) =>
      arch.sameRegister(location, register)
    )
  );
  if (stored >= 0) return stored;

  const abiIndex = abiRegisters.findIndex((candidate) =>
    arch.sameRegister(candidate, register)
  );
  if (abiIndex < 0 || abiIndex >= parameters.length) return -1;

  // If positional metadata disagrees with an explicit location, it belongs
  // to a different register bank or a later GPR and must not be guessed.
  const candidateLocations = parameterLocations(parameters[abiIndex]);
  if (
    candidateLocations.length > 0 &&
    !candidateLocations.some((location) =>
      arch.sameRegister(location, register)
    )
  ) {
    return -1;
  }
  return abiIndex;
}

export function functionParameterForRegister<T>(
  parameters: ReadonlyArray<LocatedFunctionParameter<T>> | undefined,
  register: string | undefined,
  arch: ArchModel,
  abiRegisters: readonly string[] = arch.getArgumentRegisters(),
): LocatedFunctionParameter<T> | undefined {
  if (!parameters) return undefined;
  const index = functionParameterIndexForRegister(
    parameters,
    register,
    arch,
    abiRegisters,
  );
  return index >= 0 ? parameters[index] : undefined;
}
