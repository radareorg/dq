/** Dynamic conventions specify exact slots, including an empty argument list. */
export function isDynamicConvention(name?: string): boolean {
  return name?.startsWith("dyncc:") === true;
}

/** Calling-convention properties in tcck that afcrj and tccj omit. */
export class ConventionDatabase {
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
