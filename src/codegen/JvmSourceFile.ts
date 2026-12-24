import type { FunctionNode } from "../ast/HighLevelAST.ts";
import type { RenderedSource } from "./codegen.ts";
import { type JvmCodeGenerator, jvmPreamble } from "./JvmCodeGenerator.ts";
import { KotlinCodeGenerator } from "./KotlinCodeGenerator.ts";

const kotlinDefaults = new Map([
  ["Boolean", "false"],
  ["Char", "'\\u0000'"],
  ["Byte", "0"],
  ["Short", "0"],
  ["Int", "0"],
  ["Long", "0L"],
  ["Float", "0f"],
  ["Double", "0.0"],
]);

interface Owner {
  fields: Map<string, string>;
  members: RenderedSource[];
  companion: RenderedSource[];
  facade: boolean;
}

interface Package {
  types: Set<string>;
  owners: Map<string, Owner>;
}

/** Collect rendered methods only. Imports must precede every class in a package. */
export class JvmSourceFile {
  private packages = new Map<string, Package>();
  private kotlin = false;

  append(
    generator: JvmCodeGenerator,
    fn: FunctionNode,
    source: RenderedSource = { code: generator.generateFunction(fn) },
  ) {
    const { name, packageName, types, fields, staticMember } = generator
      .sourceOwner(
        fn,
      );
    const kotlin = generator instanceof KotlinCodeGenerator;
    this.kotlin = kotlin;
    let pkg = this.packages.get(packageName);
    if (!pkg) {
      pkg = { types: new Set(), owners: new Map() };
      this.packages.set(packageName, pkg);
    }
    for (const type of types) pkg.types.add(type);
    let owner = pkg.owners.get(name);
    if (!owner) {
      owner = {
        fields: new Map(),
        members: [],
        companion: [],
        facade: kotlin && generator.isFileFacade(name),
      };
      pkg.owners.set(name, owner);
    }
    for (const [field, type] of fields) {
      if (!kotlin || kotlinDefaults.has(type)) owner.fields.set(field, type);
    }
    if (!staticMember) owner.facade = false;
    (kotlin && staticMember ? owner.companion : owner.members).push(source);
  }

  render(includes = true): RenderedSource {
    const lines: string[] = [];
    const addrs: Array<number | undefined> = [];
    let located = false;
    let headerLines: number | undefined;
    function line(text: string, addr?: number) {
      lines.push(text);
      addrs.push(addr);
    }
    function methods(items: RenderedSource[], pad: string) {
      for (const [index, item] of items.entries()) {
        if (index) line("");
        headerLines ??= lines.length;
        if (item.addrs) located = true;
        item.code.trimEnd().split("\n").forEach((text, i) =>
          line(text ? pad + text : "", item.addrs?.[i])
        );
      }
    }
    for (const [packageName, pkg] of this.packages) {
      if (lines.length) line("");
      const header = includes &&
        jvmPreamble(packageName, pkg.types, this.kotlin ? "" : ";");
      if (header) {
        for (const text of header.split("\n")) line(text);
        line("");
      }
      let first = true;
      for (const [name, owner] of pkg.owners) {
        if (!first) line("");
        first = false;
        if (owner.facade) {
          methods(owner.companion, "");
          continue;
        }
        line(`${this.kotlin ? "open " : ""}class ${name} {`);
        for (const [field, type] of owner.fields) {
          line(
            this.kotlin
              ? `    private var ${field}: ${type} = ${
                kotlinDefaults.get(type)
              }`
              : `    private ${type} ${field};`,
          );
        }
        if (owner.fields.size) line("");
        methods(owner.members, "    ");
        if (owner.companion.length) {
          if (owner.members.length) line("");
          line("    companion object {");
          methods(owner.companion, "        ");
          line("    }");
        }
        line("}");
      }
    }
    return {
      code: lines.length ? lines.join("\n") + "\n" : "",
      addrs: located ? addrs : undefined,
      headerLines,
    };
  }
}
