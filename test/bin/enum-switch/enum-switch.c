#include <stdio.h>
enum Color { RED, GREEN, BLUE, WHITE };
int main(int argc, char **argv) {
	enum Color c = (enum Color)(argc & 3);
	switch (c) {
	case RED:   return puts("red");
	case GREEN: return puts("green");
	case BLUE:  return puts("blue");
	default:    return puts("white");
	}
}
