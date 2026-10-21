struct AddCapture {
    long capture;
    __attribute__((noinline)) long operator()(long value) const {
        return capture + value;
    }
};

extern "C" __attribute__((noinline)) long apply_functor(
    const AddCapture *transform, long value) {
    return (*transform)(value) + 1;
}

extern "C" __attribute__((noinline)) long apply_function_pointer(
    long (*transform)(long), long value) {
    return transform(value) + 1;
}

extern "C" __attribute__((noinline)) long captured_lambda(long capture, long value) {
    auto transform = [capture](long input) __attribute__((noinline)) {
        return capture + input;
    };
    return transform(value) + 1;
}
