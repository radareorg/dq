#include <stdio.h>

int main(int argc, char **argv) {
	const char *cmd = argv[0];
	int total = 0;
	int i;

	for (i = 0; i < argc && cmd[i]; i++) {
		switch (cmd[i]) {
		case 'a':
			total += 1;
			break;
		case 'b':
			total += 2;
			break;
		case 'c':
			puts("cmd-c");
			break;
		default:
			total -= 1;
			break;
		}
	}
	printf("total %d\n", total);
	return total;
}
