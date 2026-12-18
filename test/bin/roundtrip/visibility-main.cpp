#include "visibility.hpp"
#include <cstdio>

int main() {
    lab::Impl impl;
    const lab::Base &base = impl;
    for (int i = -3; i <= 3; ++i) {
        std::printf("%d\n", base.compute(i));
    }
}
