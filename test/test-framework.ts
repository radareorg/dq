// Test framework for Reflow decompiler tests

export interface TestCase {
  name: string;
  binary: string;
  source?: string;
  lang?: string;
  function?: string; // Function to decompile (default: main)
  assertions: Assertion[];
}

export interface Assertion {
  type: "contains" | "regex" | "structure" | "function" | "control-flow";
  pattern: string;
  description: string;
  options?: any;
}

export class TestRunner {
  private plugin = Deno.env.get("PLUGIN") || "../reflow.r2.js";
  private r2 = "r2";

  async runTest(test: TestCase): Promise<boolean> {
    console.log(`==== Running test: ${test.name} ====`);

    if (test.source) {
      console.log(`==== Original C source for ${test.name} ====`);
      console.log(test.source);
    }

    console.log(`==== Decompiler output for ${test.name} ====`);

    const seekTarget = test.function || "main";
    let cmd = [
      this.r2,
      "-e",
      "bin.relocs.apply=true",
      "-i",
      this.plugin,
      "-q",
      "-c",
      "aaa",
      "-c",
      `s ${seekTarget}`,
      /*
      "-c",
      "pdqe reflow.debug=debug",
     */
      "-c",
      "af",
      "-c",
      "pdq",
    ];
    if (test.lang) {
      cmd = [
        this.r2,
        "-e",
        "bin.relocs.apply=true",
        "-i",
        this.plugin,
        "-q",
        "-c",
        "aaa",
        "-c",
        `s ${seekTarget}`,
        "-c",
        "pdqe reflow.debug=debug",
        "-c",
        `pdqe reflow.lang=${test.lang}`,
        "-c",
        "af",
        "-c",
        "pdq",
      ];
    }
    cmd.push(test.binary);
    const process = Deno.run({ cmd, stdout: "piped", stderr: "piped" });
    const output = new TextDecoder().decode(await process.output());
    const error = new TextDecoder().decode(await process.stderrOutput());
    const status = await process.status();

    if (!status.success) {
      console.error(`Failed to run r2 on ${test.binary}: ${error}`);
      return false;
    }

    console.log(output);

    console.log(`==== Assertions for ${test.name} ====`);

    for (const assertion of test.assertions) {
      if (!this.checkAssertion(output, assertion)) {
        console.log(`FAIL ${test.name}: ${assertion.description}`);
        return false;
      }
    }

    console.log(`PASS ${test.name}`);
    return true;
  }

  private checkAssertion(output: string, assertion: Assertion): boolean {
    switch (assertion.type) {
      case "contains":
        return output.includes(assertion.pattern);
      case "regex":
        return new RegExp(assertion.pattern).test(output);
      case "structure":
        return this.checkStructure(output, assertion);
      case "function":
        return this.checkFunction(output, assertion);
      case "control-flow":
        return this.checkControlFlow(output, assertion);
      default:
        return false;
    }
  }

  private checkStructure(output: string, assertion: Assertion): boolean {
    const patterns = assertion.pattern.split("|");
    return patterns.every((pattern) => output.includes(pattern.trim()));
  }

  private checkFunction(output: string, assertion: Assertion): boolean {
    const mainMatch = output.match(
      /int32_t (?:dbg\.)?main\([^)]*\)\s*\{([\s\S]*?)\n\}/,
    );
    if (!mainMatch) return false;

    const functionBody = mainMatch[1];
    const requirements = assertion.options || {};

    if (requirements.returnStatement) {
      const returnPattern = requirements.returnStatement;
      if (!new RegExp(returnPattern).test(functionBody)) {
        return false;
      }
    }

    if (requirements.variables) {
      for (const [varName, varType] of Object.entries(requirements.variables)) {
        const varPattern = new RegExp(`\\b${varType}\\s+${varName}\\b`);
        if (!varPattern.test(functionBody)) {
          return false;
        }
      }
    }

    return true;
  }

  private checkControlFlow(output: string, assertion: Assertion): boolean {
    const mainMatch = output.match(
      /int32_t (?:dbg\.)?main\([^)]*\)\s*\{([\s\S]*?)\n\}/,
    );
    if (!mainMatch) return false;

    const functionBody = mainMatch[1];
    const requirements = assertion.options || {};

    // Check for ternary operator as equivalent to if-else
    const hasTernary = /\?/.test(functionBody);

    if (requirements.hasIf) {
      if (!/\bif\s*\(/.test(functionBody) && !hasTernary) {
        console.log(
          `  Missing if statement or ternary in function body: ${functionBody.trim()}`,
        );
        return false;
      }
    }

    if (requirements.hasElse) {
      if (!/\belse\b/.test(functionBody) && !hasTernary) {
        console.log(
          `  Missing else statement or ternary in function body: ${functionBody.trim()}`,
        );
        return false;
      }
    }

    if (requirements.hasLoop) {
      const loopTypes = requirements.hasLoop;
      if (Array.isArray(loopTypes)) {
        const hasAnyLoop = loopTypes.some((type) => {
          switch (type) {
            case "for":
              return /\bfor\s*\(/.test(functionBody);
            case "while":
              return /\bwhile\s*\(/.test(functionBody);
            default:
              return false;
          }
        });
        if (!hasAnyLoop) return false;
      }
    }

    if (requirements.literals) {
      for (const literal of requirements.literals) {
        if (!functionBody.includes(literal)) {
          return false;
        }
      }
    }

    return true;
  }

  async runAll(tests: TestCase[]): Promise<void> {
    let pass = 0;
    let fail = 0;

    for (const test of tests) {
      if (await this.runTest(test)) {
        pass++;
      } else {
        fail++;
      }
    }

    console.log("==== Summary ====");
    console.log(`PASS: ${pass}`);
    console.log(`FAIL: ${fail}`);

    if (fail > 0) {
      console.log("Some tests FAILED");
      Deno.exit(1);
    }
  }
}
