#include <iostream>

__attribute__((noinline)) void emit(std::ostream &out, int value) {
    out << "value=" << value << std::endl;
}

__attribute__((noinline)) void format(std::ostream &out, int value) {
    out << std::hex << value << ' ' << std::dec << value << '\n';
}

__attribute__((noinline)) void extract(std::istream &in, int &x, int &y) {
    in >> x >> y;
}

__attribute__((noinline)) void report(int count) {
    std::cerr << count << " errors";
}
