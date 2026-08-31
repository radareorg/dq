// At -O0, `i < count` compiles to `subs w8, w8, w9; b.ge`, where subs writes
// the difference back to w8. The recovered condition must compare the original
// operands (i < count), not the subtraction result ((i - count) < count).
int sum(int *a, int count) {
    int total = 0;
    for (int i = 0; i < count; i++) total += a[i];
    return total;
}
int main(int argc, char **argv) { int a[1] = {argc}; return sum(a, argc); }
