# C++ callable fixture

New fixture built with Apple Clang 21.0.0 on macOS arm64:

```sh
clang++ -std=c++17 -O1 -g -fno-inline -dynamiclib \
  callable-cpp.cpp -o callable-cpp-darwin-arm64.dylib
```

The dSYM supplies source types. `apply_functor` invokes a known, nonstatic
`AddCapture::operator()(long) const` with its typed object in x0. The separate
`apply_function_pointer` has no hidden object. `captured_lambda` also retains a
real compiler-generated capturing closure and call-operator symbol; its local
stack object's lifetime/capture reconstruction remains outside the entry-object
adapter's scope. No capture layout is guessed.
