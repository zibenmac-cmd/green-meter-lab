// QR Model 2, version 6-L. Two 68-byte blocks with 18 correction bytes each
// accommodate the public washer URL, including a 64-character device ID.
const size = 41;
const blockSize = 68;
const correctionSize = 18;
const dataSize = blockSize * 2;

function multiply(a, b) {
  let result = 0;
  while (b) {
    if (b & 1) result ^= a;
    a = (a << 1) ^ ((a & 128) ? 0x11d : 0);
    b >>>= 1;
  }
  return result;
}

function correction(block) {
  let polynomial = [1];
  let root = 1;
  for (let i = 0; i < correctionSize; i++) {
    const next = Array(polynomial.length + 1).fill(0);
    polynomial.forEach((value, j) => {
      next[j] ^= value;
      next[j + 1] ^= multiply(value, root);
    });
    polynomial = next;
    root = multiply(root, 2);
  }
  const remainder = [...block, ...Array(correctionSize).fill(0)];
  for (let i = 0; i < block.length; i++) {
    const leading = remainder[i];
    polynomial.forEach((value, j) => { remainder[i + j] ^= multiply(leading, value); });
  }
  return remainder.slice(block.length);
}

function codewords(text) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > dataSize - 2) throw new RangeError('设备链接太长，无法生成贴纸');
  const bits = [];
  function append(value, count) {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  }
  append(4, 4); // Byte mode.
  append(bytes.length, 8);
  bytes.forEach(byte => append(byte, 8));
  append(0, 4);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  }
  for (let i = 0; data.length < dataSize; i++) data.push(i % 2 === 0 ? 0xec : 0x11);
  const blocks = [data.slice(0, blockSize), data.slice(blockSize)];
  const errors = blocks.map(correction);
  return [
    ...blocks[0].flatMap((value, i) => [value, blocks[1][i]]),
    ...errors[0].flatMap((value, i) => [value, errors[1][i]]),
  ];
}

export function washerLink(deviceId) {
  const url = new URL('https://um-sdg-greenpower.pages.dev/washer');
  url.searchParams.set('device', deviceId);
  return url.href;
}

export function qrModules(text) {
  const words = codewords(text);
  const modules = Array.from({length:size}, () => Array(size).fill(null));
  const put = (x, y, dark) => {
    if (x >= 0 && y >= 0 && x < size && y < size) modules[y][x] = dark;
  };
  for (let i = 0; i < size; i++) {
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) {
      const ring = Math.max(Math.abs(x), Math.abs(y));
      put(cx + x, cy + y, ring !== 2 && ring !== 4);
    }
  }
  for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
    put(34 + x, 34 + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  }
  // Format information for error correction level L and mask 0, including BCH.
  const format = i => Boolean((0x77c4 >>> i) & 1);
  for (let i = 0; i < 6; i++) put(8, i, format(i));
  put(8, 7, format(6));
  put(8, 8, format(7));
  put(7, 8, format(8));
  for (let i = 9; i < 15; i++) put(14 - i, 8, format(i));
  for (let i = 0; i < 8; i++) put(size - 1 - i, 8, format(i));
  for (let i = 8; i < 15; i++) put(8, size - 15 + i, format(i));
  put(8, size - 8, true);

  let index = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (modules[y][x] !== null) continue;
        const bit = (words[index >>> 3] ?? 0) >>> (7 - (index & 7)) & 1;
        put(x, y, Boolean(bit ^ ((x + y) % 2 === 0)));
        index++;
      }
    }
    up = !up;
  }
  return modules;
}
