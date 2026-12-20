import type { ArchModel } from "../arch/ArchUtils.ts";
import type { IRFunction } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

export interface EntryAssumption {
  register: string;
  value: bigint;
  source: string;
  fn?: number;
}

export interface ExternalFacts {
  entries: EntryAssumption[];
  errors: string[];
}

export function entryViews(
  arch: ArchModel,
  entries: EntryAssumption[],
  fn?: IRFunction,
) {
  const views = new Map<string, { value: bigint; origin: EntryAssumption }>();
  const rejected = new Set<EntryAssumption>();
  const sizes = arch.getRegisterSizes();
  for (const origin of entries) {
    if (origin.fn !== undefined && origin.fn !== fn?.addr) continue;
    const name = origin.register;
    for (const view of new Set([name, ...arch.overlappingRegisters(name)])) {
      const offset = name === view ? 0 : arch.registerBitOffset(view, name);
      if (offset === undefined) continue;
      const value = BigInt.asUintN(
        sizes.get(view) ?? 64,
        origin.value >> BigInt(offset),
      );
      const prior = views.get(view);
      const zero = arch.isZeroRegister(view);
      if ((zero && value !== 0n) || (prior && prior.value !== value)) {
        rejected.add(origin);
        if (prior) rejected.add(prior.origin);
        fn?.diagnostics.push(
          `/* reflow: conflicting entry values for ${view} (${origin.source} vs ${
            zero ? "hardware zero" : prior!.origin.source
          }) */`,
        );
      }
      views.set(view, { value, origin });
    }
  }
  for (const [name, view] of views) {
    if (rejected.has(view.origin) || arch.isZeroRegister(name)) {
      views.delete(name);
    }
  }
  return views;
}

export function assumptionNote(
  origin: EntryAssumption,
  host: Radare2Interface,
) {
  const address = Number(origin.value);
  const flag = Number.isSafeInteger(address) && address > 0
    ? host.getFlagAt?.(address)
    : undefined;
  const symbol = flag?.addr === address ? " -> " + flag.name : "";
  return `assume ${origin.register}=0x${
    origin.value.toString(16)
  } (${origin.source})${symbol}`;
}
