#![no_std]

#[no_mangle]
pub extern "C" fn subtract(value: u64) -> u64 {
    value.wrapping_sub(9)
}

#[no_mangle]
pub extern "C" fn negative() -> u64 {
    u64::MAX
}

#[no_mangle]
pub extern "C" fn signed_less(value: i64) -> u64 {
    if value < -1 {
        7
    } else {
        3
    }
}

#[no_mangle]
pub extern "C" fn narrow(value: u64) -> u64 {
    (value as u32).wrapping_add(u32::MAX) as u64
}
