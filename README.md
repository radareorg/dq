# R~FLOW~~~~

The ESIL-based decompiler for radare2

**NOTE** this is currently an experimental plugin, consider it broken and
unusable unless you care about contributing or having fun.

Recent improvements have been made to the ESIL parser, enhancing memory
reference handling and control flow operations.

--pancake

## Installation

To compile this plugin you need r2frida-compile (`r2pm -ci r2frida`). Then you
can just build it and run the `user-install` target like this:

```bash
$ make
$ make user-install
```

Note that you need frida-compile or r2frida-compile to build the final `.r2.js`
script.

## Usage

When installed the resdec plugin will get the `pdq` command

```bash
[0x00000000]> pdq?
Usage: pdq[ef?] [ninstr] - quick decompiler plugin
pdq           - decompile current function
pdq 100       - decompile 100 instructions
pdqe 1,rax,:= - decompile given esil expressoin
pdqi          - decompile one instruction
pdqt          - run tests
[0x00000000]>
```

## Documentation

- [doc/esil.md](doc/esil.md) - how esil works with examples
- [doc/esil-examples.md](doc/esil-examples.md) - 1:1 asm:esil:C code
- [doc/esil-parser.md](doc/esil-parser.md) - details about the ESIL parser
  implementation
- [doc/esil-parser-improvements.md](doc/esil-parser-improvements.md) - summary
  of recent parser enhancements
