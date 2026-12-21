#include "guards.hpp"
#include <initializer_list>
#include <cstdio>

Guard::Guard(int n) : value(n) {
    std::printf("+%d ", n);
    if (n == 2) throw 17;
}

Guard::~Guard() { std::printf("-%d ", value); }

int work(int x) {
    std::printf("w%d ", x);
    if (x == 3) throw 21;
    return x + 7;
}

int main() {
    // Success, second constructor fails, first constructor fails, work throws.
    for (auto run : {protect, guarded, checked}) {
        for (int x = 0; x < 5; ++x) {
            try {
                std::printf("=%d\n", run(x));
            } catch (int n) {
                std::printf("!%d\n", n);
            }
        }
    }
}
