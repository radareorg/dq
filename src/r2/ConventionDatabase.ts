import type { RegisterVarargs } from "./RadareInterface.ts";

/** Dynamic conventions specify exact slots, including an empty argument list. */
export function isDynamicConvention(name?: string): boolean {
  return name?.startsWith("dyncc:") === true;
}

/** Calling-convention properties in tcck that afcrj and tccj omit. */
export class ConventionDatabase {
  private varargs = new Map<string, RegisterVarargs>();
  private fields = new Map<string, string>();
  private preserved = new Map<string, string[]>();

  constructor(text: string) {
    for (const line of text.split("\n")) {
      const split = line.indexOf("=");
      if (split < 1) continue;
      const key = line.slice(0, split);
      const value = line.slice(split + 1).trim();
      this.fields.set(key, value);
      const match = /^cc\.(.+)\.preserve$/.exec(key);
      if (match) {
        const registers = registerList(value);
        if (registers) this.preserved.set(match[1], registers);
      }
    }

    // afcrj reports only the integer sequence. SysV has a second,
    // independently numbered bank in tcck. Require the complete bank.
    const floating: string[] = [];
    for (let i = 0; i < 8; i++) {
      const reg = this.get("amd64", "fparg" + i);
      if (!reg || !/^[a-zA-Z0-9_]+$/.test(reg)) break;
      floating.push(reg);
    }
    if (new Set(floating).size === 8) {
      this.varargs.set("amd64", {
        floating,
        sharedPositions: false,
        intBits: 32,
        stackOffset: 0,
      });
    }
    // Win64 duplicates variadic doubles in the corresponding integer
    // slot. The 32-byte home area distinguishes it from the 16-bit ms CC.
    if (this.get("ms", "shadow") === "32") {
      this.varargs.set("ms", {
        floating: ["xmm0", "xmm1", "xmm2", "xmm3"],
        sharedPositions: true,
        intBits: 32,
        stackOffset: 32,
      });
    }
  }

  registerVarargs(
    name = this.fields.get("default.cc"),
  ): RegisterVarargs | undefined {
    return name ? this.varargs.get(name) : undefined;
  }

  get(name: string, field: string): string | undefined {
    return this.fields.get(`cc.${name}.${field}`);
  }

  preservedRegisters(name?: string): readonly string[] | undefined {
    return (name ? this.preserved.get(name) : undefined) ??
      this.preserved.get(this.fields.get("default.cc") ?? "");
  }

  /** Ordinary calls share the model's default and need no per-call override. */
  preservationOverride(name: string): readonly string[] | undefined {
    return name === this.fields.get("default.cc")
      ? undefined
      : this.preserved.get(name);
  }

  clobbered(name: string): string[] | undefined {
    return registerList(this.get(name, "clobber"));
  }
}

function registerList(value: string | undefined): string[] | undefined {
  return value && /^[A-Za-z0-9_]+(?:,[A-Za-z0-9_]+)*$/.test(value)
    ? value.split(",")
    : undefined;
}
