int main(int argc, char ** argv) {
    int8_t* arg = ((argc > 1) ? argv[1] : "World");
    printf("Hello %s\n", arg);
    return 0;
}
