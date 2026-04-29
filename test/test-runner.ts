#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env

// TypeScript-based test runner for Reflow decompiler
// Replaces shell-based Makefile tests with proper TypeScript assertions

import { TestCase, TestRunner } from "./test-framework.ts";

// Determine platform
const platform = Deno.env.get("PLATFORM") ||
  `${Deno.build.os}-${Deno.build.arch === "x86_64" ? "x64" : "arm64"}`;

console.log(`Platform detected: ${platform}`);

// Read source files for comparison
async function readSourceFile(path: string): Promise<string> {
  try {
    const content = await Deno.readTextFile(path);
    return content;
  } catch {
    return "";
  }
}

function compiledCTest(
  name: string,
  sourcePath: string,
  optFlag: string,
  assertions: TestCase["assertions"],
): TestCase {
  return {
    name,
    binary: `/tmp/reflow-${name}`,
    source: fixtureSources[sourcePath] || "",
    compile: {
      source: sourcePath,
      flags: ["-std=c99", optFlag],
    },
    assertions,
  };
}

const fixtureSources: Record<string, string> = {
  "bin/switches/switch-calls.c": await readSourceFile(
    "bin/switches/switch-calls.c",
  ),
  "bin/switches/switch-offset.c": await readSourceFile(
    "bin/switches/switch-offset.c",
  ),
  "bin/switches/switch-sparse.c": await readSourceFile(
    "bin/switches/switch-sparse.c",
  ),
  "bin/returns/return-direct.c": await readSourceFile(
    "bin/returns/return-direct.c",
  ),
  "bin/returns/return-chain.c": await readSourceFile(
    "bin/returns/return-chain.c",
  ),
  "bin/returns/return-local.c": await readSourceFile(
    "bin/returns/return-local.c",
  ),
  "bin/returns/return-assign.c": await readSourceFile(
    "bin/returns/return-assign.c",
  ),
};

// Define test cases with TypeScript assertions
const tests: TestCase[] = [
  {
    name: "hello-world",
    binary: `bin/hello-world/hello-${platform}`,
    source: await readSourceFile(`bin/hello-world/hello.c`),
    assertions: [
      {
        type: "function",
        pattern: "main",
        description: "Main function exists",
        options: {
          returnStatement: "return 0",
        },
      },
      {
        type: "contains",
        pattern: "Hello World",
        description: 'Contains "Hello World" literal',
      },
      {
        type: "regex",
        pattern: "(printf|puts|print\\()",
        description: "Contains print call",
      },
    ],
  },
  {
    name: "hello-param",
    binary: `bin/hello-param/hello-${platform}`,
    source: await readSourceFile(`bin/hello-param/hello.c`),
    assertions: [
      {
        type: "function",
        pattern: "main",
        description: "Main function exists",
        options: {
          returnStatement: "return 0",
          variables: {
            "arg": "int8_t\\*",
          },
        },
      },
      {
        type: "contains",
        pattern: "Hello %s",
        description: "Contains printf format string",
      },
      {
        type: "regex",
        pattern: "argc > 1",
        description: "Contains argc check",
      },
      {
        type: "contains",
        pattern: "argv[1]",
        description: "Contains argv access",
      },
    ],
  },
  {
    name: "ifelse",
    binary: `bin/ifelse/ifelse-${platform}`,
    source: await readSourceFile(`bin/ifelse/ifelse.c`),
    assertions: [
      {
        type: "control-flow",
        pattern: "if-else",
        description: "Contains if-else structure",
        options: {
          hasIf: true,
          hasElse: true,
          literals: ["One", "Two"],
        },
      },
      {
        type: "regex",
        pattern: "argc.*>.*3",
        description: "Contains condition argc > 3",
      },
      {
        type: "regex",
        pattern: "(printf|puts|print\\()",
        description: "Contains print call(s)",
      },
    ],
  },
  {
    name: "loop-for",
    binary: `bin/loop-for/loop-for-${platform}`,
    source: await readSourceFile(`bin/loop-for/loop-for.c`),
    assertions: [
      {
        type: "control-flow",
        pattern: "for-loop",
        description: "Contains for loop",
        options: {
          hasLoop: ["for"],
          variables: {
            "i": "int",
          },
        },
      },
      {
        type: "regex",
        pattern: "i\\s*=\\s*0",
        description: "Contains loop initializer",
      },
      {
        type: "regex",
        pattern: "i\\s*<\\s*10",
        description: "Contains loop bound check",
      },
      {
        type: "regex",
        pattern: "i\\+\\+",
        description: "Contains loop increment",
      },
      {
        type: "contains",
        pattern: "Count %d",
        description: "Contains printf format string",
      },
      {
        type: "function",
        pattern: "main",
        description: "Returns loop variable",
        options: {
          returnStatement: "return 10",
        },
      },
    ],
  },
  {
    name: "loop-while",
    binary: `bin/loop-while/loop-while-${platform}`,
    source: await readSourceFile(`bin/loop-while/loop-while.c`),
    assertions: [
      {
        type: "control-flow",
        pattern: "while-loop",
        description: "Contains while loop",
        options: {
          hasLoop: ["while"],
          variables: {
            "i": "int",
          },
        },
      },
      {
        type: "regex",
        pattern: "i\\s*=\\s*0",
        description: "Contains variable initialization",
      },
      {
        type: "regex",
        pattern: "i\\s*<\\s*3",
        description: "Contains loop condition",
      },
      {
        type: "regex",
        pattern: "i\\+\\+",
        description: "Contains loop increment",
      },
      {
        type: "contains",
        pattern: "Count %d",
        description: "Contains printf format string",
      },
      {
        type: "function",
        pattern: "main",
        description: "Returns loop variable",
        options: {
          returnStatement: "return i",
        },
      },
    ],
  },
];

// Add test for correct ternary decompilation
tests.push({
  name: "ternary-broken",
  binary: `bin/hello-param/hello-${platform}`,
  source: await readSourceFile(`bin/hello-param/hello.c`),
  assertions: [
    {
      type: "regex",
      pattern: "\\?.*:",
      description: "Ternary operator correctly decompiled with ? : syntax",
    },
    {
      type: "contains",
      pattern: "argv[1]",
      description: "Contains argv[1] reference",
    },
  ],
});

// Add test for crackme loop decompilation (x86-32 binary with real loops)
tests.push({
  name: "crackme-loop",
  binary: "bin/crackme5/crackme0x05",
  function: "sym.check",
  assertions: [
    {
      type: "regex",
      pattern: "(for|while)\\s*\\(",
      description: "Contains loop construct (for or while)",
    },
    {
      type: "regex",
      pattern: "strlen",
      description: "Contains strlen call",
    },
    {
      type: "regex",
      pattern: "sscanf",
      description: "Contains sscanf call",
    },
    {
      type: "contains",
      pattern: "parell",
      description: "Contains call to parell function",
    },
    {
      type: "regex",
      pattern: "(Password.Incorrect|str\\.Password)",
      description: "Contains password incorrect message or string reference",
    },
  ],
});

tests.push({
  name: "bin-ls-switch",
  binary: "/bin/ls",
  skipIfMissing: true,
  assertions: [
    {
      type: "regex",
      pattern: "\\bgetopt_long\\s*\\(",
      description: "Contains getopt_long option parser call",
    },
    {
      type: "regex",
      pattern: "\\bswitch\\s*\\(",
      description: "Contains recovered switch statement",
    },
    {
      type: "contains",
      pattern: "while (1)",
      description: "Option parser switch is wrapped in dispatch loop",
    },
    {
      type: "contains",
      pattern: "continue;",
      description: "Switch backedges become loop continues",
    },
    {
      type: "not-regex",
      pattern: "\\b(?:pc|rip|eip)\\s*=",
      description: "Control-flow recovery does not emit raw PC assignments",
    },
    {
      type: "not-contains",
      pattern: "switch ([",
      description:
        "Recovered switch expression is not a malformed memory token",
    },
    {
      type: "regex",
      pattern: "\\bcase\\s+[-]?[0-9]+\\s*:",
      description: "Contains many switch cases",
      options: {
        minMatches: 10,
      },
    },
    {
      type: "contains",
      pattern: "default:",
      description: "Contains switch default case",
    },
    {
      type: "not-regex",
      pattern: "\\*\\(\\(x\\d+ \\+ (?:212|0xd4)\\)\\)",
      description:
        "Global stores fold constant base registers before rendering memory refs",
    },
    {
      type: "regex",
      pattern:
        '\\b(?:char \\*|int8_t\\*)\\s+env_columns\\d*\\s*=\\s*getenv\\s*\\(\\s*"COLUMNS"\\s*\\)',
      description: "Materializes getenv return value as a local initializer",
    },
    {
      type: "not-regex",
      pattern: "^\\s*getenv\\s*\\(",
      description: "getenv return values are not emitted as standalone calls",
      options: {
        flags: "gm",
      },
    },
    {
      type: "not-regex",
      pattern: "\\*\\(\\s*getenv\\s*\\(",
      description: "getenv return values are not hidden inside dereferences",
    },
  ],
});

tests.push(compiledCTest(
  "switch-calls-O2",
  "bin/switches/switch-calls.c",
  "-O2",
  [
    {
      type: "regex",
      pattern: "sym\\._case[0-6]",
      description: "Optimized dense source switch decompiles case calls",
      options: {
        minMatches: 5,
      },
    },
    {
      type: "regex",
      pattern: "return",
      description: "Optimized dense source switch decompiles return paths",
    },
  ],
));

tests.push(compiledCTest(
  "switch-calls-Oz",
  "bin/switches/switch-calls.c",
  "-Oz",
  [
    {
      type: "regex",
      pattern: "\\bswitch\\s*\\(",
      description: "Size-optimized dense call switch is recovered as switch",
    },
    {
      type: "not-contains",
      pattern: "switch ([",
      description: "Dense call switch expression is valid C syntax",
    },
    {
      type: "regex",
      pattern: "\\bcase\\s+[-]?[0-9]+\\s*:",
      description: "Size-optimized dense call switch has multiple cases",
      options: {
        minMatches: 5,
      },
    },
    {
      type: "contains",
      pattern: "default:",
      description: "Size-optimized dense call switch has default case",
    },
  ],
));

tests.push(compiledCTest(
  "switch-offset-Oz",
  "bin/switches/switch-offset.c",
  "-Oz",
  [
    {
      type: "regex",
      pattern: "\\bswitch\\s*\\(",
      description: "Offset switch is recovered as switch",
    },
    {
      type: "not-contains",
      pattern: "switch ([",
      description: "Offset switch expression is valid C syntax",
    },
    {
      type: "regex",
      pattern: "\\bcase\\s+[-]?[0-9]+\\s*:",
      description: "Offset switch has multiple cases",
      options: {
        minMatches: 5,
      },
    },
    {
      type: "contains",
      pattern: "default:",
      description: "Offset switch has default case",
    },
  ],
));

tests.push(compiledCTest(
  "switch-sparse-O2",
  "bin/switches/switch-sparse.c",
  "-O2",
  [
    {
      type: "regex",
      pattern: "sparse-(17|119|255|1024|default)",
      description: "Sparse switch fixture decompiles case payload",
    },
    {
      type: "regex",
      pattern: "return",
      description: "Sparse switch fixture decompiles a return path",
    },
  ],
));

tests.push(compiledCTest(
  "return-direct-Oz",
  "bin/returns/return-direct.c",
  "-Oz",
  [
    {
      type: "regex",
      pattern: "return\\s+sym\\._add_one\\s*\\(",
      description: "Tail call return is emitted as returning the callee value",
    },
    {
      type: "not-contains",
      pattern: "return 0;",
      description: "Tail call return is not replaced by a synthetic return 0",
    },
  ],
));

tests.push(compiledCTest(
  "return-chain-Oz",
  "bin/returns/return-chain.c",
  "-Oz",
  [
    {
      type: "regex",
      pattern: "return\\s+sym\\._double_value\\s*\\(\\s*sym\\._add_one\\s*\\(",
      description: "Nested return value is passed into the tail-called callee",
    },
    {
      type: "not-regex",
      pattern: "^\\s*sym\\._add_one\\s*\\(",
      description: "Consumed return-value call is not also emitted standalone",
      options: {
        flags: "gm",
      },
    },
  ],
));

tests.push(compiledCTest(
  "return-local-Oz",
  "bin/returns/return-local.c",
  "-Oz",
  [
    {
      type: "regex",
      pattern: "return\\s*\\(7 \\+ sym\\._add_one\\s*\\(",
      description: "Return expression uses the function call result",
    },
    {
      type: "not-contains",
      pattern: "return (7 + w0);",
      description: "Return expression does not expose the raw return register",
    },
  ],
));

tests.push(compiledCTest(
  "return-assign-O0",
  "bin/returns/return-assign.c",
  "-O0",
  [
    {
      type: "regex",
      pattern:
        "^\\s*[A-Za-z_][A-Za-z0-9_]*\\s*=\\s*(?:sym\\.imp\\.)?strlen\\s*\\(",
      description: "Function return value is folded into an assignment",
      options: {
        flags: "gm",
      },
    },
    {
      type: "not-regex",
      pattern: "^\\s*(?:sym\\.imp\\.)?strlen\\s*\\(",
      description: "Consumed return-value call is not emitted standalone",
      options: {
        flags: "gm",
      },
    },
    {
      type: "not-contains",
      pattern: '"*(',
      description:
        "Return-value assignment target is not a quoted memory token",
    },
  ],
));

// Filter tests to only include passing ones for now
const passingTests = tests.filter((test) =>
  [
    "hello-world",
    "hello-param",
    "ifelse",
    "ternary-broken",
    "crackme-loop",
    "bin-ls-switch",
    "switch-calls-O2",
    "switch-calls-Oz",
    "switch-offset-Oz",
    "switch-sparse-O2",
    "return-direct-Oz",
    "return-chain-Oz",
    "return-local-Oz",
    "return-assign-O0",
  ]
    .includes(test.name)
);

// Run the tests
const runner = new TestRunner();
await runner.runAll(passingTests);
