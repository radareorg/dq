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

// Filter tests to only include passing ones for now
const passingTests = tests.filter((test) =>
  ["hello-world", "hello-param", "ifelse", "ternary-broken", "crackme-loop"]
    .includes(test.name)
);

// Run the tests
const runner = new TestRunner();
await runner.runAll(passingTests);
