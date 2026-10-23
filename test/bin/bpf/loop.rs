#![no_std]

#[no_mangle]
#[inline(never)]
pub extern "C" fn step(value: u64) -> u64 {
    value.wrapping_mul(3).wrapping_add(1)
}

#[no_mangle]
#[inline(never)]
pub extern "C" fn run(limit: u64) -> u64 {
    let mut value: u64 = 0;
    let mut index = 0;
    while index < limit {
        value = step(value);
        index += 1;
    }
    value
}

#[no_mangle]
pub unsafe extern "C" fn entrypoint(input: *const u64) -> u64 {
    if input.is_null() {
        return 42;
    }
    run(core::ptr::read_unaligned(input))
}
