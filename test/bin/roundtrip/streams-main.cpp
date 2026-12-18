#include <iostream>
#include <sstream>

void emit(std::ostream &, int);
void format(std::ostream &, int);
void extract(std::istream &, int &, int &);
void report(int);

int main(int argc, char **argv) {
    std::istringstream input(argc > 1 ? argv[1] : "12 -345");
    int first = -1, second = -2;
    extract(input, first, second);
    emit(std::cout, first);
    format(std::cout, second);
    report(first);
    return input.fail();
}
