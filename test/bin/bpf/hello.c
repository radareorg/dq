/* Minimal Solana BPF hello world — no SDK needed.
 * Solana's VM exposes syscalls; sol_log prints to the program log.
 */
#include <stdint.h>

/* Solana's SBF VM registers this syscall under the name "sol_log_" */
extern void sol_log_(const uint8_t *message, uint64_t length);

/* Input is a pointer to the serialized SolanaParameters; we don't need it. */
uint64_t entrypoint(uint8_t *input) {
    (void)input;
    const uint8_t msg[] = "Hello, Solana!";
    sol_log_(msg, sizeof(msg) - 1);
    return 0; /* SUCCESS */
}
