// A stack-local array indexed by a variable: a[i] = i * n. r2 does not
// recover the array type, so the element size comes from the index scale;
// the write must render as a[i], not *(&a + i*4).
__attribute__((noinline))
int probe(int n) {
    int a[8];
    for (int i = 0; i < 8; i++) a[i] = i * n;
    return a[0] + a[3];
}
int main(int argc, char **argv) { return probe(argc); }
