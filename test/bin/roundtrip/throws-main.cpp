#include <cstdio>

void raise_int();
void raise_double();
void raise_float();
void raise_char();
void raise_bool();
void raise_ull();
void raise_custom(int);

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
    std::puts("all exception types and values matched");
}
