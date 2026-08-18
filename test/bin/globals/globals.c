#include <stdio.h>

int counter = 5;
const char *greeting = "hola";

int main(int argc, char **argv) {
	counter += argc;
	printf("%s %d\n", greeting, counter);
	return counter;
}
