# Inline syscall fixtures

`ragg-exec-x64` is generated with:

```
ragg2 -a x86 -b 64 -k linux -i exec -f elf -o ragg-exec-x64
```

It initializes EAX to zero, then writes the syscall number 59 to AL. The full
register value must be merged before looking up `execve`; using the earlier EAX
definition incorrectly produces `read`. Tests analyze these binaries without
executing them.

Build only missing fixtures with `make`; preserve the committed binaries.
