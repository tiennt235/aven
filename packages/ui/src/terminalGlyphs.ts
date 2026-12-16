/**
 * Claude Code starts each message with "⏺" (U+23FA RECORD BUTTON) on macOS.
 * Terminal fonts lack it, so the browser draws the color emoji, a grey rounded
 * square with a dot. Show a plain "●" (U+25CF) instead: both are 3 UTF-8
 * bytes and one cell wide, so nothing shifts. Works on raw output chunks; a
 * character split across chunks is held back until the next one.
 */
const FROM = [0xe2, 0x8f, 0xba]; // ⏺
const TO = [0xe2, 0x97, 0x8f]; // ●

export function plainGlyphs(): (chunk: Uint8Array) => Uint8Array {
  let carry = new Uint8Array(0);
  return (chunk) => {
    let data = chunk;
    if (carry.length) {
      data = new Uint8Array(carry.length + chunk.length);
      data.set(carry);
      data.set(chunk, carry.length);
      carry = new Uint8Array(0);
    }
    let out: Uint8Array | null = null;
    const n = data.length;
    for (let i = 0; i < n; i++) {
      if (data[i] !== 0xe2) continue;
      if (i + 2 >= n) {
        // Maybe the start of ⏺ cut off at the chunk's end: hold it back.
        const rest = data.subarray(i);
        if (rest.every((b, k) => b === FROM[k])) {
          carry = rest.slice();
          return (out ?? data).subarray(0, i);
        }
        continue;
      }
      if (data[i + 1] === FROM[1] && data[i + 2] === FROM[2]) {
        out ??= data === chunk ? data.slice() : data;
        out[i + 1] = TO[1]!;
        out[i + 2] = TO[2]!;
        i += 2;
      }
    }
    return out ?? data;
  };
}
