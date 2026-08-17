#!/usr/bin/env -S deno run --allow-read --allow-write
// Scaffold a new integration test: creates test/bin/<name>/<name>.c and
// test/bin/<name>/<name>.yaml, ready to edit.
//
// Usage: deno run --allow-read --allow-write harness/add.ts <name>

const name = Deno.args[0];
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
  console.error("usage: make -C test add NAME=my-test   (lowercase, dashes)");
  Deno.exit(1);
}

const testDir = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const dir = `${testDir}/bin/${name}`;

try {
  Deno.statSync(dir);
  console.error(`${dir} already exists`);
  Deno.exit(1);
} catch {
  // expected: does not exist yet
}

Deno.mkdirSync(dir, { recursive: true });

Deno.writeTextFileSync(
  `${dir}/${name}.c`,
  `#include <stdio.h>

int main(int argc, char **argv) {
\tprintf("${name}: %d\\n", argc);
\treturn 0;
}
`,
);

Deno.writeTextFileSync(
  `${dir}/${name}.yaml`,
  `# ${name}: describe what decompiler feature this exercises
program: ${name}.c
cflags: [-O1]
# status: broken          # uncomment while the decompiler can't handle it yet
checks:
  - has: "${name}: %d"    # string literal survives decompilation
  - matches: \\breturn\\b
  # - any:                # tolerate equivalent constructions
  #     - matches: \\bfor\\s*\\(
  #     - matches: \\bwhile\\s*\\(
  # - lacks: goto         # contract: control flow must be structured
`,
);

console.log(`created ${dir}/${name}.c`);
console.log(`created ${dir}/${name}.yaml`);
console.log(`edit both, then run: make -C test integration FILTER=${name}`);
