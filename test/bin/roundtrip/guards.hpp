#pragma once

struct Guard {
    int value;
    Guard(int);
    ~Guard();
};

int work(int);
int protect(int);
int guarded(int);
int checked(int);
