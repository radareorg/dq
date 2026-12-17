// cc -O2 -fno-builtin-strcmp -o crackme-c crackme.c
#include <stdio.h>
#include <string.h>

__attribute__((noinline))
static int check_password(const char *input) {
    return strcmp(input, "r2strcmp!") == 0;
}

int main(int argc, char **argv) {
    char line[128];
    const char *input;
    if (argc == 1) {
        fputs("Password: ", stdout);
        fflush(stdout);
        if (!fgets(line, sizeof(line), stdin)) {
            line[0] = '\0';
        }
        line[strcspn(line, "\r\n")] = '\0';
        input = line;
    } else if (argc == 2) {
        input = argv[1];
    } else {
        fprintf(stderr, "Usage: %s [password]\n", argv[0]);
        return 2;
    }

    if (!check_password(input)) {
        puts("Invalid Password!");
        return 1;
    }
    puts("Password OK :)");
    return 0;
}
