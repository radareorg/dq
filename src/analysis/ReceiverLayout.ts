import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  hasFixedBaseOffset,
  instructionExprs,
  type IRFunction,
  MemoryExpression,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type {
  classMethodsAt,
  CPlusPlusClassFact,
} from "../semantics/CPlusPlusTypes.ts";
import { swiftSymbolInfo } from "../semantics/SwiftDemangler.ts";
import { swiftTypeNameFromMangled } from "../semantics/SwiftMangling.ts";

import { visitEntryReads } from "./EntryRegisters.ts";
export interface ReceiverLayout {
  aliases?: ReadonlyMap<number, ReadonlySet<string>>;
  register: string;
  fields: ReadonlyMap<number, string | undefined>;
}

/** A declaring type alone cannot establish an instance or its register. */
export function receiverLayout(
  fn: IRFunction,
  facts: readonly CPlusPlusClassFact[],
  methods: ReturnType<typeof classMethodsAt>,
  r2: Radare2Interface | undefined,
  arch: ArchModel,
): ReceiverLayout | undefined {
  if (
    !facts.length || fn.sharedSwiftMethod || fn.swiftResume ||
    methods.length > 1 || methods[0]?.method.isStatic
  ) return;
  const mangled = r2?.getMangledName?.(fn.addr);
  if (swiftSymbolInfo(mangled)?.isStatic) return;

  // Swift closures can carry an enclosing type without a class method entry.
  const type = fn.receiver?.owner ?? swiftTypeNameFromMangled(mangled);
  const cls = methods[0]?.cls ?? (type && facts.find((c) => c.name === type));
  if (
    !cls || !cls.fields?.length || cls.swiftLayoutConflict ||
    cls.fieldLayoutConflict
  ) return;
  const { module, object } = fn.attributes;
  if (
    object && cls.name !== object &&
    (!module || cls.name !== module + "." + object)
  ) {
    return;
  }
  if (fn.receiver && cls.name !== fn.receiver.owner) return;
  let register = fn.receiver?.storage ??
    (cls.lang === "swift"
      ? arch.selfRegisterName()
      : arch.getArgumentRegisters()[0]);
  let aliases: ReceiverLayout["aliases"];
  // An outlined SwiftUI closure can receive its capture as an ordinary
  // argument. Require independent loads at distinct State field offsets,
  // with the argument (or a saved copy) reaching each load on every path.
  const first = arch.getArgumentRegisters()[0];
  if (
    !fn.receiver && first && cls.lang === "swift" &&
    swiftSymbolInfo(mangled)?.kind === "closure"
  ) {
    const state = new Set(
      cls.fields.filter((f) => f.type?.startsWith("SwiftUI.State<")).map((f) =>
        f.offset
      ),
    );
    const seen = new Set<number>();
    let accessor = false;
    const copies = visitEntryReads(fn, arch, [first], undefined, true);
    for (const block of fn.basicBlocks.values()) {
      for (const inst of block.instructions) {
        if (inst.isCall() && inst.callTarget?.includes("State.wrappedValue")) {
          accessor = true;
        }
        for (const effect of instructionExprs(inst)) {
          if (
            !(effect instanceof AssignExpression &&
              effect.src instanceof MemoryExpression)
          ) {
            continue;
          }
          const ref = effect.src.memref;
          if (
            hasFixedBaseOffset(ref) && state.has(ref.offset) &&
            copies.get(inst.addr)?.has(ref.base.name)
          ) seen.add(ref.offset);
        }
      }
    }
    if (accessor && seen.size >= 2) {
      register = first;
      aliases = copies;
    }
  }
  if (!register) return;
  const fields = new Map<number, string | undefined>();
  for (const { name, offset } of cls.fields) {
    if (
      !name || offset === undefined || !Number.isSafeInteger(offset) ||
      offset < 0
    ) continue;
    // Aliased offsets (including unions) cannot select a unique member.
    fields.set(
      offset,
      fields.has(offset) && fields.get(offset) !== name ? undefined : name,
    );
  }
  return fields.size ? { register, fields, aliases } : undefined;
}
