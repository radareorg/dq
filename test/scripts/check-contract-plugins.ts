// Exercise the same commands in the standard and full CFabric plugin hosts.
const [r2, bundle, library] = Deno.args;
const decoder = new TextDecoder();
const inc = "examples/contracts/increment.json";
for (
  const host of [["-i", bundle], ...(library ? [["-c", "L " + library]] : [])]
) {
  const run = (command: string, bytes = "00040011c0035fd6") => {
    const result = new Deno.Command(r2, {
      args: [
        "-NN",
        "-q",
        "-a",
        "arm",
        "-b",
        "64",
        ...host,
        "-c",
        "af",
        "-c",
        command,
        "hex://" + bytes,
      ],
    }).outputSync();
    if (!result.success) throw Error(decoder.decode(result.stderr));
    return decoder.decode(result.stdout).trim();
  };
  const inferred = JSON.parse(run("pdqvi"));
  if (inferred.bits !== 32 || inferred.returns !== "(w0 + 1)") {
    throw Error("unexpected inferred contract");
  }
  const equivalent = run("pdqvd");
  if (!equivalent.includes("PROVED decompiled 32-bit AST returns (w0 + 1)")) {
    throw Error(equivalent);
  }
  // Change only the decompiler's ESIL input. Machine bytes still add one.
  const changed = run("ahe 2,w0,+,w0,=,w0,x0,=;pdqvd");
  if (!changed.includes("REFUTED decompiled 32-bit AST returns (w0 + 2)")) {
    throw Error(changed);
  }
  const raw = JSON.parse(run("pdqvs examples/contracts/wrap.smt2"));
  if (raw.status !== "sat" || raw.model.x !== "0xff") {
    throw Error("missing wrap model");
  }
  const proved = run("s 4;pdqv " + inc + " @ 0");
  if (proved.split("\n").filter((s) => s.startsWith("PROVED ")).length !== 3) {
    throw Error(proved);
  }
  const at = run("pdqv examples/contracts/at.json", "4000003400040011c0035fd6");
  if (
    !at.includes("PROVED at 0x4 after") || !at.includes("PROVED at 0x8 before")
  ) throw Error(at);
  const refuted = run("pdqv " + inc, "4000003400040011c0035fd6");
  if (!refuted.includes("REFUTED returns")) throw Error(refuted);
  const unsupported = run("pdqv " + inc, "000040f9c0035fd6");
  if (!unsupported.startsWith("INCONCLUSIVE")) throw Error(unsupported);
  const path = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(path, run("pdqv* " + inc));
    const replay = run("pdqvs " + path).split("\n").map((line) =>
      JSON.parse(line).status
    );
    if (replay.join(",") !== "sat,unsat,unsat,unsat") {
      throw Error("unexpected replay " + replay);
    }
  } finally {
    await Deno.remove(path);
  }
  console.log(
    "PASS AST equivalence, inference, contract verification, refutation, unsupported instruction, SAT model and replay",
    host[1],
  );
}
