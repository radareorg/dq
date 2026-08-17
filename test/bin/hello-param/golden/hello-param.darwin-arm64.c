int32_t main(int32_t argc, int8_t** argv) {
    int8_t* arg = ((argc > 1) ? argv[1] : "World");
    printf("Hello %s\n", arg);
    return 0;
}
