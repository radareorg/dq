// A string address passed to a void* parameter (free) must render as a
// pointer, not a decoded string literal; a char* parameter (puts) keeps it.
#include <stdlib.h>
#include <stdio.h>

int main(void) {
    free("foo");
    puts("bar");
    return 0;
}
