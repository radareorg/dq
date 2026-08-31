// A call whose result is dead (immediately followed by a use of another value
// in the primary return register's ABI siblings) must not be deleted. Here
// snprintf's result is unused and puts follows; snprintf must survive.
#include <stdio.h>
int g(int n) {
    char buf[16];
    snprintf(buf, sizeof(buf), "%d", n);
    puts(buf);
    return 3;
}
int main(int argc, char **argv) { return g(argc); }
