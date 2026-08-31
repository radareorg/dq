// A function that reads only its first parameter must not gain a spurious
// second parameter from ESIL access over-approximation (aeafj `.I` lists an
// untouched arg register that `.N` marks as a noise read).
int classify(int n) {
    if (n < 0) return -1;
    if (n == 0) return 0;
    return 1;
}

int main(int argc, char **argv) {
    return classify(argc - 1);
}
