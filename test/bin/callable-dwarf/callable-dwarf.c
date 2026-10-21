// New DWARF fixture: repeated, nested, variadic and empty callable types.
typedef int (*Repeat)(int, int);
typedef long (*Nested)(int (*)(int), int);
typedef int (**DoublePointer)(int);
typedef int (*Variadic)(const char *, ...);
typedef void (*VoidCallback)(void);
typedef void (*UnknownCallback)();
typedef void (*WithContext)(void *);
// A direct nested return declarator is retained as unknown until supported.
typedef int (*(*Factory)(int))(long);
typedef int (*(* const QualifiedFactory)(int))(long);
typedef int (*(*FactoryArray[2])(int))(long);

Repeat repeat_callback;
Nested nested_callback;
DoublePointer double_pointer_callback;
Variadic variadic_callback;
VoidCallback void_callback;
UnknownCallback unknown_callback;
WithContext context_callback;
Factory factory_callback;
QualifiedFactory qualified_factory_callback;
FactoryArray factory_array;

int main(void) { return 0; }
