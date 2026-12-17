#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
	size_t count = (size_t)argc & 7;
	char *buffer = malloc(16);
	if (!buffer) return 1;
	memset(buffer, '.', 16);
	memcpy(buffer, "roundtrip", count);
	buffer[15] = '\0';
	puts(buffer);
	free(buffer);
	return 0;
}
