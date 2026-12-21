// Consume fresh DEX integration outputs from the java-runtime target.
const dir = ".out/jvm";
await Deno.mkdir(dir, { recursive: true });
async function run(command: string, ...args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    cwd: dir,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!result.success) throw Error(command + " failed");
}
async function method(name: string) {
  const source = await Deno.readTextFile(".out/" + name + ".out");
  return source.replace(/^lang = \w+\s*/, "");
}
await Deno.writeTextFile(
  dir + "/Division.java",
  `
class Division {
  int clicks;
  void click() { clicks++; }
  static class android { static class util { static class Log {
    static int errors;
    static int e(String tag, String message, Throwable ex) {
      if (!(ex instanceof ArithmeticException)) throw new AssertionError(ex);
      return ++errors;
    }
  }}}
  ${await method("java-try-finally")}
  public static void main(String[] args) {
    Division d = new Division();
    if (d.safeDiv(-17, 4) != -4 || d.clicks != 1 || android.util.Log.errors != 0 ||
        d.safeDiv(1, 0) != 0 || d.clicks != 2 || android.util.Log.errors != 1)
      throw new AssertionError();
  }
}
`,
);
await run("javac", "Division.java");
await run("java", "Division");
console.log("PASS Java division, handler binding and finally");
