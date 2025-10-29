// Test framework for Reflow decompiler tests

export interface TestCase {
  name: string;
  binary: string;
  source?: string;
  lang?: string;
  assertions: Assertion[];
}

export interface Assertion {
  type: 'contains' | 'regex' | 'structure';
  pattern: string;
  description: string;
}

export class TestRunner {
  private plugin = "../plugin.r2.js";
  private r2 = "r2";

  async runTest(test: TestCase): Promise<boolean> {
    console.log(`==== Running test: ${test.name} ====`);
    
    if (test.source) {
      console.log(`==== Original C source for ${test.name} ====`);
      console.log(test.source);
    }

    console.log(`==== Decompiler output for ${test.name} ====`);

    let cmd = [this.r2, "-i", this.plugin, "-q", "-s", "main", "-c", "af", "-c", "pdq"];
    if (test.lang) {
      cmd = [this.r2, "-i", this.plugin, "-q", "-s", "main", "-c", `pdqe reflow.lang=${test.lang}`, "-c", "af", "-c", "pdq"];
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
      case 'contains':
        return output.includes(assertion.pattern);
      case 'regex':
        return new RegExp(assertion.pattern).test(output);
      case 'structure':
        // TODO: implement structural checks
        return false;
      default:
        return false;
    }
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

