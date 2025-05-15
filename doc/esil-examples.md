# ESIL examples

Here there are some examples to understand how ESIL works, which constructions are made to find out relationships between disassembly, esil and C code.

## Example 1: Hello World

You can take this simple C program:

```c
#include <stdio.h>

int main() {
	printf ("Hello World\n");
	return 0;
}
```

Which results into this disassembly:

```console
sub sp, sp, 0x20
stp x29, x30, [var_10h]
add x29, sp, 0x10
mov w8, 0
str w8, [var_8h]
stur wzr, [x29, -4]
adrp x0, 0x100003000
add x0, x0, 0xf98
bl sym.imp.printf
ldr w0, [var_8h]
ldp x29, x30, [var_10h]
add sp, sp, 0x20
ret
```

The output from the pseudo decompiler of radare2 is like this:

```console
$ r2 -q -c 'af;pdco' test/bin/hello
WARN: Relocs has not been applied. Please use `-e bin.relocs.apply=true` or `-e bin.cache=true` next time
 // callconv: x0 arm64 (x0, x1, x2, x3, x4, x5, x6, x7, stack);
int main (int argc, char **argv) {
 0x100003f58 |     loc_0x100003f58:
 0x100003f58 |         sp = sp - 0x20 // [00] -r-x section size 52 named 0.__TEXT.__text
 0x100003f5c |         [var_10h] = (x29, 2)
 0x100003f60 |         x29 = sp + 0x10
 0x100003f64 |         w8 = 0
 0x100003f68 |         [var_8h] = w8
 0x100003f6c |         [x29 -4] = 0 // argc
 0x100003f70 |         x0 = 0x100003000
 0x100003f74 |         x0 = x0 + 0xf98 // "Hello World\n" section.2.__TEXT.__cstring
 0x100003f78 |         sym.imp.printf ()  // int printf("Hello World\n")
 0x100003f7c |         w0 = [var_8h] // sp
 0x100003f80 |         (x29, 2) = 3
 0x100003f84 |         sp = sp + 0x20
 0x100003f58 |         return x0;
 0x100003f84 | }
$
```


