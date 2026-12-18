#include "templates.hpp"

namespace lab {
#ifdef REBUILT
template<> int apply<int>(const Box<int, 3> &, int);
#else
template<class T> __attribute__((noinline)) T apply(const Box<T, 3> &box, T x) {
    return box(twice(x));
}
#endif
}

int main(int argc, char **) {
    lab::Box<int, 3> box{4};
    return lab::apply(box, argc);
}
