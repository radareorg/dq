# Amiga Hunk binaries

Run radare2's Workbench script after analysis to identify library bases,
register arguments and calls through A6. With a sibling radare2 checkout and
its test binaries, build r2dq with `make` and run

```sh
r2 -N -e bin.relocs.apply=true -A -i ../radare2/scripts/workbench.r2.js \
  -i r2dq.r2.js -qc 'pdq @ main' ../radare2/test/bins/amiga/amigaterm_020
```

The same command works with `amigaterm_kick13`. Both examples recover
`IntuitionBase = OpenLibrary("intuition.library", 1);` and the two
`OpenDevice` calls for `serial.device`. Local functions without names keep
their address labels. Run `deno run --allow-run test/scripts/check-amiga.ts`
to check both variants, including a rebased image.
