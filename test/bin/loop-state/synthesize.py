#!/usr/bin/env python3
"""Build tiny V850 ELF samples without a cross compiler; never overwrite fixtures."""
import argparse
import struct
from pathlib import Path


def branch(condition, source, target):
    displacement = target - source
    assert displacement % 2 == 0 and -256 <= displacement <= 254
    displacement &= 0x1ff
    return struct.pack('<H', 0x580 | condition | ((displacement & 0x1f0) << 7) | ((displacement & 0xe) << 3))


def function(parts):
    labels, position = {}, 0
    for part in parts:
        if isinstance(part, str) and part.endswith(':'):
            labels[part[:-1]] = position
        else:
            position += 2 if isinstance(part, tuple) else len(bytes.fromhex(part))
    result = bytearray()
    for part in parts:
        if isinstance(part, str) and part.endswith(':'):
            continue
        result.extend(branch(part[0], len(result), labels[part[1]]) if isinstance(part, tuple) else bytes.fromhex(part))
    return bytes(result)


# uint32_t xor_bytes(uint32_t seed, const uint8_t *buffer, uint32_t length)
# The header saves the pre-decrement count, decrements it, then tests the save.
fold = function([
    '0650', (5, 'test'),             # mov r6,r10; br test
    'body:', '874f0100', '413a', '2951', # ld.bu [r7],r9; add 1,r7; xor r9,r10
    'test:', '0828', '5f42', 'e029', (10, 'body'), '7f00',
])
# The firmware CRC loop behind a standard ABI wrapper: seed, buffer, length, table.
crc = function([
    '0608', '0830', '0940', '2096ff00', (5, 'test'),
    'body:', '872f0100', '413a', '0148', '2549', '5249', 'c24a', 'c849',
    '294f0100', '0128', '882a', '0908', '2509',
    'test:', '0628', '0530', '5f32', 'e029', (10, 'body'), '0150', '7f00',
])
text = fold + b'\0' * ((-len(fold)) % 4) + crc
crc_offset = (len(fold) + 3) & ~3
strings = b'\0xor_bytes\0crc_bytes\0'
section_names = b'\0.text\0.symtab\0.strtab\0.shstrtab\0'
symbols = b'\0' * 16 + struct.pack('<IIIBBH', 1, 0x1000, len(fold), 0x12, 0, 1) + struct.pack('<IIIBBH', 11, 0x1000 + crc_offset, len(crc), 0x12, 0, 1)
text_offset = 0x100
symbol_offset = (text_offset + len(text) + 3) & ~3
string_offset = symbol_offset + len(symbols)
names_offset = string_offset + len(strings)
section_offset = (names_offset + len(section_names) + 3) & ~3
header = struct.pack('<16sHHIIIIIHHHHHH', b'\x7fELF\x01\x01\x01'+b'\0'*9, 2, 87, 1, 0x1000, 52, section_offset, 0x30000000, 52, 32, 1, 40, 5, 4)
program = struct.pack('<IIIIIIII', 1, text_offset, 0x1000, 0x1000, len(text), len(text), 5, 4)
sections = b'\0'*40
sections += struct.pack('<IIIIIIIIII', 1, 1, 6, 0x1000, text_offset, len(text), 0, 0, 4, 0)
sections += struct.pack('<IIIIIIIIII', 7, 2, 0, 0, symbol_offset, len(symbols), 3, 1, 4, 16)
sections += struct.pack('<IIIIIIIIII', 15, 3, 0, 0, string_offset, len(strings), 0, 0, 1, 0)
sections += struct.pack('<IIIIIIIIII', 23, 3, 0, 0, names_offset, len(section_names), 0, 0, 1, 0)
image = bytearray(section_offset + len(sections))
for offset, data in [(0, header+program), (text_offset, text), (symbol_offset, symbols), (string_offset, strings), (names_offset, section_names), (section_offset, sections)]:
    image[offset:offset+len(data)] = data
parser = argparse.ArgumentParser()
parser.add_argument('output', nargs='?', default='/tmp/ralift-loop-state-v850.elf')
with open(parser.parse_args().output, 'xb') as output:
    output.write(image)
