// Build only this new fixture; no Foundation or Objective-C runtime calls.
typedef long (^LongTransform)(long value);

__attribute__((noinline)) long apply_block(LongTransform transform, long value) {
    long result = transform(value);
    return result + 1;
}

__attribute__((noinline)) long captured_block(long capture, long value) {
    LongTransform transform = ^long(long input) { return capture + input; };
    return apply_block(transform, value);
}
