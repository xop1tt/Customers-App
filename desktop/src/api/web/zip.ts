// ZIP для веб-версии (пакет W4): чтение книги .xlsx при импорте и запись .xlsx при экспорте. Повторяет
// `unzip_entries` и `export::zip` ядра: только stored и deflate, предел распакованного объёма. Сжатие — встроенные
// в браузер CompressionStream / DecompressionStream («deflate-raw»), без сторонних библиотек.

export type ZipProblem = "corrupt" | "too_big" | "method";
export class ZipError extends Error {
  problem: ZipProblem;
  constructor(problem: ZipProblem) {
    super(problem);
    this.problem = problem;
  }
}

const u16 = (b: Uint8Array, at: number) => (at + 2 <= b.length ? b[at]! | (b[at + 1]! << 8) : -1);
const u32 = (b: Uint8Array, at: number) => (at + 4 <= b.length ? (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16)) + b[at + 3]! * 0x1000000 : -1);
const starts = (b: Uint8Array, at: number, sig: number[]) => sig.every((x, i) => b[at + i] === x);

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream, limit = Infinity): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(data);
      c.close();
    },
  });
  const reader = source.pipeThrough(stream as unknown as ReadableWritablePair<Uint8Array, Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ZipError("too_big");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Файлы архива, которые выбрал `wanted` (имя → содержимое), распакованных байт не больше `maxTotal`. */
export async function unzip(data: Uint8Array, wanted: (name: string) => boolean, maxTotal: number): Promise<Map<string, Uint8Array>> {
  const bad = () => new ZipError("corrupt");
  let eocd = -1;
  for (let i = data.length - 22, n = 0; i >= 0 && n < 70_000; i--, n++) {
    if (starts(data, i, [0x50, 0x4b, 5, 6])) { eocd = i; break; }
  }
  if (eocd < 0) throw bad();
  const count = u16(data, eocd + 10);
  let at = u32(data, eocd + 16);
  if (count < 0 || at < 0) throw bad();
  const out = new Map<string, Uint8Array>();
  let total = 0;
  const names = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (!starts(data, at, [0x50, 0x4b, 1, 2])) throw bad();
    const method = u16(data, at + 10), csize = u32(data, at + 20), usize = u32(data, at + 24);
    const nlen = u16(data, at + 28), xlen = u16(data, at + 30), clen = u16(data, at + 32), local = u32(data, at + 42);
    if ([method, csize, usize, nlen, xlen, clen, local].some((v) => v < 0) || at + 46 + nlen > data.length) throw bad();
    const name = names.decode(data.subarray(at + 46, at + 46 + nlen));
    at += 46 + nlen + xlen + clen;
    if (!wanted(name)) continue;
    if (!starts(data, local, [0x50, 0x4b, 3, 4])) throw bad();
    const start = local + 30 + u16(data, local + 26) + u16(data, local + 28);
    if (start + csize > data.length) throw bad();
    const raw = data.subarray(start, start + csize);
    // Предел считается по настоящему объёму распакованного: заявленным размерам в архиве верить нельзя.
    if (total + usize > maxTotal) throw new ZipError("too_big");
    if (method === 0) {
      total += raw.length;
      if (total > maxTotal) throw new ZipError("too_big");
      out.set(name, raw.slice());
    } else if (method === 8) {
      try {
        const body = await pipe(raw, new DecompressionStream("deflate-raw"), maxTotal - total);
        total += body.length;
        out.set(name, body);
      } catch (e) {
        if (e instanceof ZipError) throw e;
        throw bad();
      }
    } else throw new ZipError("method");
  }
  return out;
}

let table: Uint32Array | null = null;
export function crc32(b: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP со сжатием deflate (как `export::zip` ядра): заголовки версии 2.0, дата 01.01.1980. */
export async function zip(files: [string, Uint8Array][]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const le = (n: number, bytes: number) => {
    const a = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) a[i] = Math.floor(n / 2 ** (8 * i)) & 0xff;
    return a;
  };
  const cat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  for (const [name, body] of files) {
    const packed = await pipe(body, new CompressionStream("deflate-raw"));
    const n = enc.encode(name);
    if (offset + packed.length > 0xffffffff) throw new ZipError("too_big");
    const head = cat(new Uint8Array([20, 0, 0, 0, 8, 0, 0, 0, 0x21, 0]), le(crc32(body), 4), le(packed.length, 4), le(body.length, 4), le(n.length, 2), new Uint8Array([0, 0]));
    const local = cat(new Uint8Array([0x50, 0x4b, 3, 4]), head, n, packed);
    central.push(cat(new Uint8Array([0x50, 0x4b, 1, 2, 20, 0]), head, new Uint8Array(10), le(offset, 4), n));
    chunks.push(local);
    offset += local.length;
  }
  const dir = cat(...central);
  const end = cat(new Uint8Array([0x50, 0x4b, 5, 6, 0, 0, 0, 0]), le(files.length, 2), le(files.length, 2), le(dir.length, 4), le(offset, 4), new Uint8Array([0, 0]));
  return cat(...chunks, dir, end);
}
