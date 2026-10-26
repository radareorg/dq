# Loop state regression samples

These immutable, tiny samples implement a byte XOR fold in V850 E2, x86-64, and
ARM64 machine code. Their header copies the old count, decrements the live
count, then tests the copy. The V850 sample also contains the firmware's CRC
loop behind a standard calling-convention wrapper, with the table passed as an
argument. No firmware image or proprietary binary is needed to run the tests.

The contracts cover jump preservation, header evaluation order, loop-carried
parameter storage, pointer increments, table reads, and returning values that
reach the exit through a predecessor. The runtime test adds explicit C
prototypes, recompiles the recovered C for the host, and compares 2,064 cases
per function at each of `-O0`, `-O2`, and `-O3` with UBSan against independent
XOR/CRC implementations. It checks zero-length input and high-bit seeds, making
signed shifts observable.

Run `make -C test loop-state-runtime` or the ordinary `make test`. YAML
contracts run with `make -C test integration FILTER=loop-state`.

Reproduce into new files, without overwriting the committed samples:

```
python3 test/bin/loop-state/synthesize.py /tmp/loop-state-v850.elf
clang -target x86_64-unknown-linux-gnu -c test/bin/loop-state/x86_64.s -o /tmp/loop-state-x86_64-state.o
clang -target aarch64-unknown-linux-gnu -c test/bin/loop-state/arm64.s -o /tmp/loop-state-arm64.o
```
