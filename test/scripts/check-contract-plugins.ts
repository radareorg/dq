// Exercise the same commands in the standard and full CFabric plugin hosts.
const [r2, bundle, library] = Deno.args;
const decoder = new TextDecoder();
const inc = "examples/contracts/increment.json";
for (
  const host of [["-i", bundle], ...(library ? [["-c", "L " + library]] : [])]
) {
  const run = (
    command: string,
    bytes = "00040011c0035fd6",
    arch = "arm",
    analysis = "af",
  ) => {
    const result = new Deno.Command(r2, {
      args: [
        "-NN",
        "-q",
        "-a",
        arch,
        "-b",
        "64",
        ...host,
        "-c",
        analysis,
        "-c",
        command,
        "hex://" + bytes,
      ],
    }).outputSync();
    if (!result.success) throw Error(decoder.decode(result.stderr));
    return decoder.decode(result.stdout).trim();
  };
  const local = JSON.parse(run("pdqvj", "4800003400040011c0035fd6"));
  if (
    local.status !== "PROVED" || local.completeBlocks !== 3 ||
    local.proved !== 3 || local.transfers !== 2 || !local.entryClosed ||
    local.closedBlocks !== 3
  ) throw Error(JSON.stringify(local));
  const tail = JSON.parse(
    run("pdqvj", "02000014c0035fd6c0035fd6", "arm", "af @ 8;af"),
  );
  if (
    !tail.entryClosed || tail.directExits !== 1 ||
    tail.blocks[0].steps[0].directExit !== 8
  ) throw Error(JSON.stringify(tail));
  const badTail = JSON.parse(
    run("ahe 4,pc,:=;pdqvj", "02000014c0035fd6c0035fd6", "arm", "af @ 8;af"),
  );
  if (
    badTail.entryClosed || badTail.status !== "REFUTED" ||
    badTail.directExits !== 0
  ) throw Error(JSON.stringify(badTail));
  const loop = JSON.parse(run("pdqvj", "00000034c0035fd6"));
  if (!loop.entryClosed || loop.closedBlocks !== 2) {
    throw Error(JSON.stringify(loop));
  }
  const blocked = JSON.parse(
    run("ahe 2,w0,+,w0,=,w0,x0,= @ 4;pdqvj", "4800003400040011c0035fd6"),
  );
  if (
    blocked.entryClosed || blocked.closedBlocks !== 1 ||
    blocked.status !== "REFUTED"
  ) throw Error(JSON.stringify(blocked));
  const mismatch = run("ahe 2,w0,+,w0,=,w0,x0,=;s 4;pdqvb");
  if (!mismatch.includes("REFUTED 0x0") || !mismatch.includes("PROVED 0x4")) {
    throw Error(mismatch);
  }
  for (
    const bytes of [
      "1f00016b4c000054e003012ac0035fd6",
      "4800003600040011c0035fd6",
      "e8079f1ac0035fd6",
      "1001909ac0035fd6",
      "e09f00b20001a8720000210a7f01007211000010c0035fd6",
      "008480b90068a1b80078a1b8960e178bc0035fd6",
      "8019407a8419437a08fd4993c0035fd6",
      "e007bf29fa571429fa575429e007c128c0035fd6",
      "080500710001016b2805891a080500f12805899ac0035fd6",
      "1f0400311f0400b11f0440311f00012b8419433a841143ba841143fac0035fd6",
    ]
  ) {
    const checked = JSON.parse(run("pdqvj", bytes));
    if (checked.status !== "PROVED") throw Error(JSON.stringify(checked));
  }
  for (
    const [bytes, reason] of [["00021fd6", "indirect destination"], [
      "02000094c0035fd6c0035fd6",
      "callee effects",
    ]]
  ) {
    const result = run("pdqvx", bytes);
    if (!result.includes("entry open")) throw Error(result);
    if (!result.includes("PROVED 0x0") || !result.includes(reason)) {
      throw Error(result);
    }
  }
  const wrongTarget = run("ahe x17,pc,:=;pdqvb", "00021fd6");
  if (!wrongTarget.includes("REFUTED 0x0")) throw Error(wrongTarget);
  const wrongInc = run(
    "ahe zf,!,?{,2,x9,+,}{,x9,},x8,=;pdqvb",
    "2805899ac0035fd6",
  );
  if (!wrongInc.includes("REFUTED 0x0")) throw Error(wrongInc);
  const missingFlags = run("ahe 1,x8,-,x8,=;pdqvb", "080500f1c0035fd6");
  if (!missingFlags.includes("INCONCLUSIVE 0x0")) throw Error(missingFlags);
  const wrongCmn = run(
    "ahe 0x2,-1,*,w0,==,$z,zf,:=,31,$s,nf,:=,31,$c,cf,:=,31,$o,vf,:=;pdqvb",
    "1f040031c0035fd6",
  );
  if (!wrongCmn.includes("REFUTED 0x0")) throw Error(wrongCmn);
  const missingOverflow = run(
    "ahe 0x1,-1,*,w0,==,$z,zf,:=,31,$s,nf,:=,31,$c,cf,:=;pdqvb",
    "1f040031c0035fd6",
  );
  if (!missingOverflow.includes("INCONCLUSIVE 0x0")) {
    throw Error(missingOverflow);
  }
  const wrongShift = run("ahe 8,x8,ASR,x8,=;pdqvb", "08fd4993c0035fd6");
  if (!wrongShift.includes("REFUTED 0x0")) throw Error(wrongShift);
  const badScale = run(
    '"ahe 32,x17,1,x16,<<,+,[4],~,x16,=";pdqvb',
    "307ab0b8c0035fd6",
  );
  if (!badScale.includes("REFUTED 0x0")) throw Error(badScale);
  const wrongMask = run(
    "ahe 0,0x2,w11,&,==,31,$s,nf,:=,$z,zf,:=,0,cf,:=,0,vf,:=;pdqvb",
    "7f010072c0035fd6",
  );
  if (!wrongMask.includes("REFUTED 0x0")) throw Error(wrongMask);
  const stack = "fd7bbfa9fd7b01a9fd7b41a9fd7bc1a8bfc319b8a0235a78c0035fd6";
  const pairs = JSON.parse(run("pdqvj", stack));
  if (pairs.proved !== 7) throw Error(JSON.stringify(pairs));
  const narrowLoad = run(
    "ahe 160,sp,+,[4],4,160,sp,+,+,[4],w21,=,w26,=;pdqvb",
    "fa575429c0035fd6",
  );
  if (!narrowLoad.includes("INCONCLUSIVE 0x0")) throw Error(narrowLoad);
  const badOffset = run("ahe 32,sp,-=,fp,sp,=[8],lr,sp,8,+,=[8];pdqvb", stack);
  if (!badOffset.includes("REFUTED 0x0")) throw Error(badOffset);
  const wrongSelect = run(
    "ahe zf,?{,x9,}{,x16,},x16,=;pdqvb",
    "1001909ac0035fd6",
  );
  if (!wrongSelect.includes("REFUTED 0x0")) throw Error(wrongSelect);
  const partial = run(
    "ahe w1,w0,==,$z,zf,:=;pdqvf;pdqvx;pdqva",
    "1f00016b4c000054e003012ac0035fd6",
  );
  if (
    !partial.includes("PARTIAL block 0x0") ||
    !partial.includes("INCONCLUSIVE 0x0 cmp") ||
    !partial.includes("3/4 local effects")
  ) throw Error(partial);
  const inferred = JSON.parse(run("pdqvi"));
  if (inferred.bits !== 32 || inferred.returns !== "(w0 + 1)") {
    throw Error("unexpected inferred contract");
  }
  const equivalent = run("pdqvd");
  if (!equivalent.includes("PROVED decompiled 32-bit AST returns (w0 + 1)")) {
    throw Error(equivalent);
  }
  for (
    const [bytes, expected] of [
      [
        "1f00016b00c0811ac0035fd6",
        "PROVED decompiled 32-bit AST returns ((w0 s> w1) ? w0 : w1)",
      ],
      [
        "1f00016b0080811ac0035fd6",
        "PROVED decompiled 32-bit AST returns ((w0 > w1) ? w0 : w1)",
      ],
      [
        "1f0001eb00c0819ac0035fd6",
        "PROVED decompiled 64-bit AST returns ((x0 s> x1) ? x0 : x1)",
      ],
      [
        "1f0001eb00c0811ac0035fd6",
        "PROVED decompiled 32-bit AST returns (bv64(x0 s> x1) ? w0 : w1)",
      ],
      [
        "1f00016b0080819ac0035fd6",
        "PROVED decompiled 64-bit AST returns (bv32(w0 > w1) ? x0 : x1)",
      ],
      ["00040051c0035fd6", "PROVED decompiled 32-bit AST returns (w0 - 1)"],
    ]
  ) {
    const verdict = run("pdqvd", bytes);
    if (!verdict.includes(expected)) throw Error(bytes + " " + verdict);
  }
  const setup = (cmd: string) =>
    run(
      cmd,
      "7f2303d5fd7bbfa9fd030091010000902190009120008052020000941f2003d5c0035fd66674735f7265616400",
      "arm",
      "af sym.imp.err @ 32;tn 32;af",
    );
  const direct = setup("pdqvd");
  if (
    !direct.includes(
      "PROVED decompiled AST call setup only at 0x18, BL 0x20 (x0 = 0x1, x1 = 0x24)",
    )
  ) throw Error(direct);
  const wrongStatus = setup("ahe 2,w0,=,w0,x0,= @ 20;pdqvd");
  if (!wrongStatus.includes("REFUTED decompiled AST call setup only")) {
    throw Error(wrongStatus);
  }
  const wrapper = (cmd: string) =>
    run(
      cmd,
      "7f2303d5fd7bbfa9fd0300910500009420008052fd7bc1a8ff2303d5c0035fd6000000f9c0035fd6",
      "arm",
      "af sym.imp.putchar @ 32;af",
    );
  const wrapped = wrapper("pdqvd");
  if (
    !wrapped.includes(
      "PROVED decompiled 32-bit AST wrapper BL 0x20 (w0), w0 = 1",
    )
  ) throw Error(wrapped);
  const changedResult = wrapper("ahe 2,w0,=,w0,x0,= @ 16;pdqvd");
  if (
    !changedResult.includes(
      "REFUTED decompiled 32-bit AST wrapper BL 0x20 (w0), w0 = 2",
    )
  ) throw Error(changedResult);
  const dispatch = run(
    "pdqvd",
    "480000d008210191080140b9490000d029310191290140b90801092a4800003454060014480000d008a10091080140b948000034a70500144f050014",
  );
  if (
    !dispatch.includes(
      "PROVED decompiled AST all exits, 3 ordered reads, branch 0x1970 (destination only), branch 0x16d0 (destination only), branch 0x1574 (destination only)",
    )
  ) throw Error(dispatch);
  const writeByte = run(
    "pdqvd",
    "7f2303d5ff8300d1fd7b01a9fd430091a0f31f38a10700d120008052220080520500009400008052fd7b41a9ff830091ff0f5fd6000000f9c0035fd6",
    "arm",
    "af sym.imp.write @ 52;af",
  );
  if (
    !writeByte.includes(
      "PROVED decompiled 32-bit AST wrapper BL 0x34 (1, &byte(x0), 1), w0 = 0",
    )
  ) throw Error(writeByte);
  const compareBytes =
    "283040f90a1940f9093040f92b1940f95f010beb6d00005420008052c0035fd66a00005400008012c0035fd6081d40f9291d40f91f0109eb0cffff544bffff546800009008b10091080140b91f0100710800819a2900809a00a1019121a10191020000141f2003d50000018bc0035fd6";
  const compare = run(
    "e scr.color=0;pdq;pdqvd",
    compareBytes,
    "arm",
    "af sym.imp.strcoll @ 104;af",
  );
  if (
    !compare.includes("bool is_equal") || compare.includes("zf ?") ||
    !compare.includes(
      "PROVED decompiled AST all exits, 7 ordered reads, 4 W0 cases, tail 0x68",
    )
  ) throw Error(compare);
  const early = run(
    "pdqvd",
    "283040f90a1940f9093040f92b1940f95f010beb6d00005420008052c0035fd66a00005400008012c0035fd600a0019121a00191760f0014",
  );
  if (
    !early.includes(
      "PROVED decompiled AST early returns from 0x10 only, x10 s> x11 -> w0 = 1, x10 s< x11 -> w0 = -1, otherwise continue at 0x2c",
    )
  ) throw Error(early);
  const incrementIfNonzero = run("pdqvd", "4000003400040011c0035fd6");
  if (
    !incrementIfNonzero.includes(
      "PROVED decompiled 32-bit AST returns ((w0 != 0) ? (w0 + 1) : w0)",
    )
  ) throw Error(incrementIfNonzero);
  const twoReturns = run(
    "pdqvd",
    "1f0000716d00005400040011c0035fd600040051c0035fd6",
  );
  if (
    !twoReturns.includes(
      "PROVED decompiled 32-bit AST returns ((w0 s> 0) ? (w0 + 1) : (w0 - 1))",
    )
  ) throw Error(twoReturns);
  // Change only the decompiler's ESIL input. Machine bytes still add one.
  const changed = run("ahe 2,w0,+,w0,=,w0,x0,=;pdqvd");
  if (!changed.includes("REFUTED decompiled 32-bit AST returns (w0 + 2)")) {
    throw Error(changed);
  }
  // Analyze the separate destination first so af keeps the wrapper boundary.
  const adapter = (command: string) =>
    run(
      command,
      "e80300aae00301aae10308aa020000141f2003d50000018bc0035fd6",
      "arm",
      "af sym.func.14 @ 20;af",
    );
  const swap = JSON.parse(adapter("pdqvi"));
  if (swap.tail?.target !== "0x14" || swap.tail.args.join(",") !== "x1,x0") {
    throw Error("wrong inferred argument permutation");
  }
  const transfer = adapter("pdqvd");
  if (
    !transfer.includes(
      "PROVED decompiled 64-bit AST tail 0x14 (x0 = in.x1, x1 = in.x0",
    )
  ) throw Error(transfer);
  const duplicate = adapter("ahe x0,x1,= @ 8;pdqvd");
  if (!duplicate.includes("REFUTED decompiled 64-bit AST tail")) {
    throw Error(duplicate);
  }
  // A preserved frame can leave assignments separate from declarations.
  const explicitFrame = run(
    "pdqvd",
    "7f2303d5fc6fbaa9fa6701a9f85f02a9f65703a9f44f04a9fd7b05a9fd430191ff0319d1f40301aaf30300aab5c301d1bf0a00f91f0000714c00005400000094c0035fd6",
  );
  if (
    !explicitFrame.includes(
      "PROVED decompiled AST prologue only before 0x2c: x20 = in.x1",
    ) || !explicitFrame.includes("x19 = in.x0")
  ) throw Error(explicitFrame);
  const saved = JSON.parse(
    run("pdqvi", "7f2303d5fd7bbfa9fd030091f40301aaf30300aac0035fd6"),
  );
  if (
    saved.prologue?.before !== "0x14" || saved.prologue.saves.x20 !== "x1" ||
    saved.prologue.saves.x19 !== "x0"
  ) throw Error("wrong prologue contract");
  const frame = run(
    "af @ 0x14;pdqv examples/contracts/frame.json",
    "fd7bbfa9fd03009103000094fd7bc1a8c0035fd600040091c0035fd6",
  );
  if (
    !frame.includes("PROVED call 0x14") || !frame.includes("PROVED preserve") ||
    !frame.includes("PROVED expects m1")
  ) throw Error(frame);
  const countdown = run(
    "pdqv examples/contracts/countdown.json",
    "6000003400040051e0ffff35c0035fd6",
  );
  if (
    !countdown.includes("PROVED at 0x4 before") ||
    !countdown.includes("PROVED returns 0")
  ) throw Error(countdown);
  const rv = run(
    "pdqv examples/contracts/rv64.json",
    "1305150067800000",
    "riscv",
  );
  if (
    !rv.includes("PROVED returns x10 + 1") || !rv.includes("PROVED independent")
  ) throw Error(rv);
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
