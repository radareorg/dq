#include "visibility.hpp"

__attribute__((noinline)) int lab::Base::twice(int x) {
    return x * 2;
}

__attribute__((noinline)) int lab::Base::adjust(int x) const {
    return twice(x) + 1;
}

__attribute__((noinline)) int lab::Impl::adjust(int x) const {
    return Base::adjust(x) + 2;
}
