#pragma once

namespace lab {
template<class T, int N> struct Box {
    T bias;
    __attribute__((noinline)) T scale(T x) const { return (x + bias) * N; }
    __attribute__((noinline)) T operator()(T x) const { return scale(x); }
};

template<class T> __attribute__((noinline)) T twice(T x) {
    return x + x;
}

template<class T> T apply(const Box<T, 3> &box, T x);
}
