// The stack-protector guard is a GOT slot named only by a covering segment
// flag; the reloc table names it __stack_chk_guard. It must render as the
// reloc symbol, not a synthetic global.
#include <string.h>
int check(const char *s) {
    char buf[16];
    strncpy(buf, s, sizeof(buf) - 1);
    buf[15] = 0;
    return (int)strlen(buf);
}
int main(int argc, char **argv) {
    return check(argv[0]);
}
