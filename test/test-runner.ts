#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run

// Main test runner script
// Defines test cases and runs them using the test framework

import { TestRunner, TestCase } from "./test-framework.ts";

// Determine platform
const platform = Deno.env.get("PLATFORM") || `${Deno.build.os}-${Deno.build.arch}`;
const bindir = `bin/${platform}`;

// Define test cases
const tests: TestCase[] = [
  {
    name: "hello-world",
    binary: `${bindir}/hello-world/hello-world`,
    assertions: [
      { type: 'contains', pattern: 'Hello World', description: 'Contains "Hello World"' },
      { type: 'regex', pattern: 'printf', description: 'Contains printf call' },
    ],
  },
  {
    name: "hello-world-python",
    binary: `${bindir}/hello-world/hello-world`,
    lang: "python",
    assertions: [
      { type: 'regex', pattern: 'def main', description: 'Contains Python def main' },
      { type: 'contains', pattern: 'Hello World', description: 'Contains "Hello World"' },
      { type: 'regex', pattern: 'print', description: 'Contains print call' },
    ],
  },
  // Add more test cases here...
];

// Run the tests
const runner = new TestRunner();
await runner.runAll(tests);