#include <cstdio>
#include <stdexcept>
#include <typeinfo>

void raise_int();
void raise_double();
void raise_float();
void raise_char();
void raise_bool();
void raise_ull();
void raise_custom(int);
void raise_logic();
void raise_range();

template <typename T, typename F>
static bool check(F call, T expected) {
    try {
        call();
    } catch (T value) {
        return value == expected;
    } catch (...) {
        return false;
    }
    return false;
}

int main() {
    if (!check(raise_int, 17) || !check(raise_double, 3.5) ||
        !check(raise_float, -1.25f) || !check(raise_char, 'X') ||
        !check(raise_bool, true) || !check(raise_ull, 42ULL) ||
        !check([] { raise_custom(-9); }, -9)) {
        return 1;
    }
    try {
        raise_logic();
    } catch (const std::logic_error &e) {
        if (typeid(e) != typeid(std::logic_error)) return 2;
        std::puts(e.what());
    }
    try {
        raise_range();
    } catch (const std::out_of_range &e) {
        std::puts(e.what());
    }
    std::puts("all exception types and values matched");
}
