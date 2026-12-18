namespace lab {
template<class T, int N> struct Box {
    T bias;
    __attribute__((noinline)) T scale(T x) const { return (x + bias) * N; }
    __attribute__((noinline)) T operator()(T x) const { return scale(x); }
};

template<class T> __attribute__((noinline)) T twice(T x) {
    return x + x;
}

template<class T> __attribute__((noinline)) T apply(const Box<T, 3> &box, T x) {
    return box(twice(x));
}
}

int main(int argc, char **) {
    lab::Box<int, 3> box{4};
    return lab::apply(box, argc);
}
