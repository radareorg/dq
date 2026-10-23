//! Sample 3: compute / CU burn test.
//!
//! Sums 1..=N in a loop and logs the result. Useful to watch the compute unit
//! meter in the program log, and to confirm 64-bit arithmetic works in the VM.

#![no_std]

extern "C" {
    fn sol_log_(msg: *const u8, len: u64);
    fn sol_log_64_(a: u64, b: u64, c: u64, d: u64, e: u64);
}

const N: u64 = 10_000;

#[inline(always)]
fn sum_to(n: u64) -> u64 {
    let mut acc: u64 = 0;
    let mut i: u64 = 1;
    while i <= n {
        acc = acc.wrapping_add(i);
        i += 1;
    }
    acc
}

#[no_mangle]
pub unsafe extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    let msg = b"sum(1..=n):";
    sol_log_(msg.as_ptr(), msg.len() as u64);
    sol_log_64_(N, sum_to(N), 0, 0, 0);
    0 // SUCCESS
}
