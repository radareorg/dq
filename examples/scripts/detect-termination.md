# Detect termination calls

The TypeScript source is [detect-termination.ts](detect-termination.ts). From
the repository root, build with `make`, then run:

```sh
make -C examples/scripts detect-termination
```

The Makefile compiles the script with `r2frida-compile -B iife -S -T full`, then
runs the committed Linux x86-64 `exit(-1)` fixture through
`pdq. detect-termination.js`, checking and displaying the result:

```c
/* termination: exit(-1) at 0x10014d9 */
int main(int argc, char ** argv) {
    exit(-1);
    return 0;
}
```

Addresses and signatures depend on the input. To inspect your own function:

```text
s main
pdq. examples/scripts/detect-termination.js
```

The script uses a typed `visitCall` visitor in `beforeRender` and wraps the
default renderer with its findings. It detects direct `exit`, `_exit` and
`abort` calls; indirect callees and other termination APIs are outside this
example's detection rules. A nonconstant argument is reported as `dynamic`. It
preserves the recovered source and does not write comments into radare2.

The findings array belongs to this invocation. Running the script twice does not
duplicate registrations or retain the previous function's findings.
