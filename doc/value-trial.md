# Register value trials · 2026-12-21

**Keep the current pass in production.** The [production follow-up](#production-follow-up)
applies the local optimizations measured after this trial.

For an isolated join, try the existing block exits first. For repeated
distant reads, reuse the interval already checked by the local scan. Block arguments earned no additional correct
answers in this trial. There is no demonstrated reason to pay for a second
analysis on every decompilation.

## What was lost?

Clang compiled [pair.c](../test/value-trial/pair.c) into a four-block ARM64
function. The empty assembly constraints keep the argument setup in each arm.
[The capture](../test/value-trial/pair.ts) replays the instructions through
IRBuilder with a reduced register profile. At `main + 36` the call snapshot
has no constant for either argument. The predecessor at +8 still has
`(11, 1)` and the one at +20 has `(22, 2)`. The join prefix stores the frame
and sets the frame pointer. It preserves both arguments.

The production C output already passes the right pair through two locals.
With the default goto budget it prints two copies of the return call.
Setting `pdqe.inline.gotos=0` yields one copy, 12 lines instead of 13, and
zero gotos in both versions. Recompiling each output with an instrumented
`_consume` and running with argc 1, 2 and 3 produced one call per run, the
expected ordered pairs and exit codes 222, 111 and 111, matching the binary.
This is a structuring opportunity. Changing the budget globally had no
line-count or goto benefit on the other two functions below.

## Same queries, different costs

All readers answer the same ordered tuple query immediately before a call or
comparison. They return distinct complete tuples or decline. Each comparison
checks the input operands, not the result of flag reconstruction. These are
offline readers. None inserts expressions into generated source.

| Reader | Algorithm | Exact answers on 15 join-sensitive reads | Code to maintain in the trial |
| --- | --- | ---: | --- |
| A | Current fixed point and instruction snapshots | 1 | Existing pass |
| exits | A plus predecessor snapshots guarded by `registerWriteBefore` | 6 | 28 lines plus A |
| S | Existing local definition scan plus a backward tuple worklist | 15 | 36 lines of scan adapter plus shared worklist |
| L | Same worklist, lazily record and reverse each visited block's writes | 15 | 13 lines plus write extraction and worklist |
| B | Index ordered writes by block and register, binary search, memoize exit projections | 15 | 95 lines of index and extraction plus worklist |
| C | Same index, demand-built block parameters, incoming operands and uses | 15 | 95 lines plus 85 for the graph and tuple reader |

The common worklist in [demand.ts](../test/value-trial/demand.ts) is 37
lines. Counts are physical lines at `2ff0454`, excluding the common harness
and shared imports where a file contains several alternatives. They measure
prototype size. The trial added 926 lines under `test/value-trial`, including
fixtures, controls and profiling. **Production delta for the original experiment was zero.** No production
scan can be deleted on this evidence. A genuine reduction counts lines added
minus lines actually removed, including adapters, invalidation and fallbacks.
Track test and documentation size separately. Never credit a hypothetical
deletion while its old client still runs.

The 15 reads cover the compiled call and two reads each on a diamond, a
bridge after the join, a prefix overwrite, a preserving call, a self-loop,
a two-entry loop and a swap loop. The loops save the final pair across a
call, then restore it for a second call. The swap includes zero iterations.
A recovers the overwritten scalar. The exits reader also recovers the
compiled call, plain diamond and preserving call. It declines on a bridge,
a changed input or a recurrence. All readers passed the 258 ordinary reads
and four required abstentions for opaque effects and clobbers. Reporting one
aggregate accuracy would hide the join differences. Reversing predecessor
order kept the answers. Changing a call policy and removing one incoming
edge also passed after full rebuilds. No reader exhausted a budget.

### Latency

Each cell gives **QuickJS / JavaScriptCore** median microseconds including
construction. The first table isolates just the candidate scalar work.
The same 256 instructions and 128 probes give very different results when
the distance to the definition changes. The near case alternates compares
and calls with fresh definitions. The distant case repeatedly compares x0
after 127 intervening x1 writes. These are controlled workloads, not estimates
of their prevalence.

| Workload | S | L | B | C |
| --- | ---: | ---: | ---: | ---: |
| Compiled pair, 1 | 206 / 20 | 236 / 16 | 325 / 18 | 331 / 35 |
| Bridge, 2 | 192 / 6 | 206 / 4 | 242 / 7 | 242 / 8 |
| Swap, 2 | 405 / 14 | 347 / 11 | 412 / 14 | 387 / 11 |
| Near, first | 71 / 10 | 5022 / 98 | 6293 / 114 | 6258 / 110 |
| Near, all | 6122 / 115 | 16288 / 176 | 8085 / 127 | 8050 / 124 |
| Distant, first | 906 / 28 | 2279 / 70 | 2680 / 81 | 2605 / 79 |
| Distant, all | 172319 / 1278 | 9971 / 144 | 3907 / 54 | 3861 / 74 |

A still supplies memory and general expressions. The relevant integration
cost includes A, falling back only when A cannot answer. These rows measure
the combined query path. The exits column leaves unresolved reads on the
bridge and swap. A alone misses all three workloads below.

| Workload | A | exits | A + S | A + L | A + B | A + C |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Compiled pair | 2579 / 88 | 2815 / 91 | 2931 / 93 | 3228 / 93 | 3132 / 104 | 3046 / 107 |
| Bridge | 828 / 20 | 890 / 23 | 1037 / 27 | 1005 / 25 | 1198 / 26 | 1845 / 27 |
| Swap | 1956 / 46 | 2098 / 48 | 2438 / 60 | 2574 / 61 | 3212 / 58 | 2414 / 57 |

The harness rotates the readers and constructs fresh IR outside the timer.
It records the first run separately, then 11 rebuilds per cell. First run
includes warmup effects from earlier readers. Treat small differences as
noise. Distant-all p90 was 174091 / 1854 µs for S, 4050 / 89 for B and
3949 / 92 for C. The main QuickJS run was at low process priority and had
noisy tails. The distant case ran separately at normal priority. Compare
within a row. Peak RSS from `/usr/bin/time -l` for the whole main process
was 28.9 MiB for r2/QuickJS and 358 MiB for standalone JSC. Both totals
include the runtime, all readers and fixtures. They cannot rank the readers
by memory.

## How often does the real pipeline need the extra answer?

A separate instrumented QuickJS run counted access to the public register
maps and shadowed the call argument alias scan. All addresses are for
`main`. Join calls are calls in blocks with at least two predecessors.
The final column counts distinct constant x0/x1 tuples available from every
predecessor with an unchanged prefix, regardless of actual arity.

| Input | Blocks | Public maps touched / snapshots | Direct gets / unique site-register keys | Call alias lookups / entries examined | Calls / join calls / qualifying sites |
| --- | ---: | ---: | ---: | ---: | ---: |
| pair 0x100000334 | 4 | 1 / 12 | 0 / 0 | 3 / 21 | 1 / 1 / 1 |
| roundtrip C 0x100000460 | 13 | 18 / 69 | 10 / 9 | 29 / 286 | 9 / 2 / 0 |
| /bin/ls 0x100000960 | 153 | 61 / 772 | 40 / 32 | 166 / 3391 | 48 / 17 / 0 |

Direct gets exclude map iteration and bulk visitors. The call scan is a
separate measurement. A canonical key returned the identical expression
or absence for **198 of 198** call lookups. The follow-up tests shifted
aliases, partial writes, noncanonical script maps and conflicting entries. Public map counts alone cannot
justify removing snapshots. On ls the primary pass took 413 ms, lifting
431 ms, remaining pipeline work including instrumentation 3271 ms and
rendering 26 ms. Profiling adds work and requests exits. Use the uninstrumented
timings below for user-visible latency.

### Plugin control

Clean sessions at the same revision, `af` at main, default C, r2's internal
`?t pdqj` timer excluding plugin load. Parsed JSON matched on every paired
run. The first two inputs have three warm repetitions. ls ran once to bound
CPU use. Times are milliseconds.

| Input | QuickJS first / warm median | Full CFabric with JSC first / warm median | C lines / goto / lines naming raw registers |
| --- | ---: | ---: | ---: |
| pair | 85.8 / 84.3 | 74.8 / 13.6 | 13 / 0 / 8 |
| roundtrip C | 262.1 / 259.5 | 117.4 / 47.0 | 49 / 5 / 25 |
| /bin/ls | 3228.5 / — | 626.1 / — | 770 / 65 / 415 |

The fully native CFabric subset handled the arithmetic leaf and rejected
the multi-block caller. It cannot run this experiment. Its installed binary
used ABI 209. Rebuilding for ABI 211 required equivalent regex character
class spellings in an isolated checkout with CFabric `284d290c`. The table
uses the unmodified full plugin. Its speedup includes host integration
and runtime differences. It says nothing about the choice of value graph.

## Reproduce

Production sources were pinned to `bd7f9ef` and trial files to `2ff0454`.
macOS 27.2.1 arm64, r2 6.2.7 +41289 ABI 211, Deno 2.9.9, Apple clang
21.0.0, system JavaScriptCore and r2's QuickJS. The reduced capture is
checked in. The following commands build only the standalone experiment.

```sh
deno run --check test/value-trial/run.ts
deno run test/value-trial/baseline-test.ts
work=$(mktemp -d)
clang -O1 -fno-optimize-sibling-calls test/value-trial/pair.c -o "$work/pair"
for name in bench profile; do
  r2pm -r r2frida-compile -T none -B iife -cS -o "$work/$name.r2.js" "test/value-trial/$name.ts"
done
/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc "$work/bench.r2.js"
r2 -NNq -i "$work/bench.r2.js" -c q -
for file in "$work/pair" test/bin/roundtrip/crackme-c-darwin-arm64 /bin/ls; do
  r2 -NNq -e scr.color=false -c "s main;af;. $work/profile.r2.js" "$file"
done
```

For the plugin control build `make cfabric all`. In separate `r2 -NNq`
sessions run `s main;af`, also `af @ sym._consume` on pair, then load
either `. ./r2dq.r2.js` or `L ./build/cfabric/core_r2dq_cfabric.dylib`.
Time repeated `?t pdqj` commands and compare the parsed results.
The measured file SHA-256 digests in table order were
`53e375943c8748b5bde8142dd6738cf0870c463778d70ba6fac7c3e6d4b5de35`,
`14897c0d6395083e85172088d5df90a49fc2ac0f238ee64cd4ff5fafe07a2b70` and
`a7a0dcb67e60a7b726801c220a17ed7e139c99fe7c7bbacf4880e9779ba11e9c`.

## Decision boundary

The prototype domain is small nonnegative constants and whole-register
copies over x0–x3, including ARM64 zero-extending immediate writes. It
assumes the fixture CFGs are reachable. S uses the existing local scan.
L, B and C share a restricted write extractor. B and C follow correlated
tuples to a fixed point with explicit limits. C builds demanded merge
parameters and use sets, without full trivial-parameter pruning or SSA exit.
The readers discard edge identity after forming complete tuples. They do
not prove expression replay, handle general memory or reconstruct source
conditions. No candidate has shown a behavioral improvement on an existing
application. Do not migrate a production consumer on these results.

Reopen the choice on an application where a lost correlation causes a wrong
argument or condition. Record actual backward distances and repeated visits.
Require the same behavior and ordered effects, then compare source quality,
tail latency, peak memory per reader and net production lines removed.

## Production follow-up

The new **I** reader in [the harness](../test/value-trial/demand.ts) uses
the same local query as S. It remembers the last successful write or entry
interval per register spelling after a long scan. The cutoff of 16 is a
heuristic. No map is allocated for short scans. A read inside the interval
uses the previous result. A later read checks the intervening suffix for
writes, clobbers and control transfers before extending the interval.
Blocked reads never extend it. A new analysis or mapper context starts
fresh. No incoming tuples or experimental graph nodes enter production.

In the 256-instruction distant-read fixture at `03b362b`, I answered the
same tuple queries as S. Median microseconds include reader construction.
Run the benchmark with `globalThis.trialCase = "distant"` before the bundle
to isolate this workload. The near-read control uses `"long"`.

| Runtime | First read S | First read I | 128 reads S | 128 reads I |
| --- | ---: | ---: | ---: | ---: |
| QuickJS | 965 | 977 | 174015 | 4013 |
| JavaScriptCore | 28 | 25 | 1463 | 64 |

On JavaScriptCore the near-read control took 99 µs for 128 reads with
either reader. These are query costs. Whole-function speedups depend on
how many distant reads recur in each phase.

[Register tests](../test/register-definition-test.ts) compare both query
orders against fresh scans, exercise overlapping writes, calls and block
boundaries, and count instruction visits on repeated reads. The alias lookup
checks the target's register group directly. A map containing multiple
matching non-null views retains insertion order. Recovered argument maps
continue to prefer the exact spelling.

The five production files changed by `e3c0c80`, `3d3fbe7`, `03b362b` and
`60e91f2` gained 156 lines and lost 193, **37 fewer production lines**.
This includes the index and its consumers, the shared entry check, the
simpler Objective-C copy and spill walk, and shared expression traversal.
Tests and benchmark code grew by 126 lines net. Two isolated full CFabric
builds used `d36a4b6` as the base, with only those five source files
replaced for the second build. Parsed `pdqj` output matched for pair,
roundtrip C and ls at main, with 13, 49 and 770 source lines respectively.
