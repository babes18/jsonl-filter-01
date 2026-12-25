// JSONL object filter: keep only lines that are a single RFC 8259 JSON
// object, byte for byte. Iterative validator, so deep nesting cannot
// overflow the call stack, and invalid UTF-8 inside strings is dropped.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

type Frame = { obj: boolean; state: number };
// object states: 0 key-or-end, 1 key, 2 colon, 3 value, 4 comma-or-end
// array  states: 0 value-or-end, 1 value, 4 comma-or-end

function skipWs(b: Buffer, i: number): number {
  while (i < b.length && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0d)) i++;
  return i;
}

// Parse a JSON string starting at b[i] === '"'. Returns index past the
// closing quote, or -1 when invalid.
function parseString(b: Buffer, i: number): number {
  i++;
  while (i < b.length) {
    const c = b[i];
    if (c === 0x22) return i + 1;
    if (c < 0x20) return -1;
    if (c === 0x5c) {
      const e = b[i + 1];
      if (e === 0x75) {
        for (let k = 2; k < 6; k++) {
          const h = b[i + k];
          const hex = (h >= 0x30 && h <= 0x39) || (h >= 0x61 && h <= 0x66) || (h >= 0x41 && h <= 0x46);
          if (!hex) return -1;
        }
        i += 6;
      } else if (e === 0x22 || e === 0x5c || e === 0x2f || e === 0x62 || e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74) {
        i += 2;
      } else return -1;
      continue;
    }
    if (c < 0x80) { i++; continue; }
    // Validate one UTF-8 sequence strictly (no overlongs, no surrogates).
    let len = 0, cp = 0, min = 0;
    if (c >= 0xc2 && c <= 0xdf) { len = 2; cp = c & 0x1f; min = 0x80; }
    else if (c >= 0xe0 && c <= 0xef) { len = 3; cp = c & 0x0f; min = 0x800; }
    else if (c >= 0xf0 && c <= 0xf4) { len = 4; cp = c & 0x07; min = 0x10000; }
    else return -1;
    if (i + len > b.length) return -1;
    for (let k = 1; k < len; k++) {
      const cc = b[i + k];
      if ((cc & 0xc0) !== 0x80) return -1;
      cp = (cp << 6) | (cc & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return -1;
    i += len;
  }
  return -1;
}

function parseNumber(b: Buffer, i: number): number {
  if (b[i] === 0x2d) i++;
  if (b[i] === 0x30) i++;
  else if (b[i] >= 0x31 && b[i] <= 0x39) { while (b[i] >= 0x30 && b[i] <= 0x39) i++; }
  else return -1;
  if (b[i] === 0x2e) {
    i++;
    if (!(b[i] >= 0x30 && b[i] <= 0x39)) return -1;
    while (b[i] >= 0x30 && b[i] <= 0x39) i++;
  }
  if (b[i] === 0x65 || b[i] === 0x45) {
    i++;
    if (b[i] === 0x2b || b[i] === 0x2d) i++;
    if (!(b[i] >= 0x30 && b[i] <= 0x39)) return -1;
    while (b[i] >= 0x30 && b[i] <= 0x39) i++;
  }
  return i;
}

function parseLiteral(b: Buffer, i: number, word: string): number {
  for (let k = 0; k < word.length; k++) if (b[i + k] !== word.charCodeAt(k)) return -1;
  return i + word.length;
}

// True when the whole line is exactly one JSON value and it is an object.
function isObjectLine(b: Buffer): boolean {
  let i = skipWs(b, 0);
  if (b[i] !== 0x7b) return false;
  const stack: Frame[] = [{ obj: true, state: 0 }];
  i++;
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    i = skipWs(b, i);
    const c = b[i];
    if (top.state === 4) {
      if (c === 0x2c) { top.state = 1; i++; continue; }
      if (c === (top.obj ? 0x7d : 0x5d)) { stack.pop(); i++; continue; }
      return false;
    }
    if (top.obj && top.state <= 1) {
      if (c === 0x7d && top.state === 0) { stack.pop(); i++; continue; }
      if (c !== 0x22) return false;
      i = parseString(b, i);
      if (i < 0) return false;
      top.state = 2;
      continue;
    }
    if (top.obj && top.state === 2) {
      if (c !== 0x3a) return false;
      top.state = 3;
      i++;
      continue;
    }
    // A value is expected (object state 3, array state 0/1).
    if (!top.obj && c === 0x5d && top.state === 0) { stack.pop(); i++; continue; }
    top.state = 4;
    if (c === 0x7b) { stack.push({ obj: true, state: 0 }); i++; }
    else if (c === 0x5b) { stack.push({ obj: false, state: 0 }); i++; }
    else if (c === 0x22) { i = parseString(b, i); if (i < 0) return false; }
    else if (c === 0x74) { i = parseLiteral(b, i, "true"); if (i < 0) return false; }
    else if (c === 0x66) { i = parseLiteral(b, i, "false"); if (i < 0) return false; }
    else if (c === 0x6e) { i = parseLiteral(b, i, "null"); if (i < 0) return false; }
    else { i = parseNumber(b, i); if (i < 0) return false; }
  }
  return skipWs(b, i) === b.length;
}

function filter(data: Buffer): Buffer {
  const out: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= data.length; i++) {
    if (i === data.length || data[i] === 0x0a) {
      if (i > start || i < data.length) {
        const line = data.subarray(start, i);
        if (isObjectLine(line)) out.push(line, Buffer.from("\n"));
      }
      start = i + 1;
    }
  }
  return Buffer.concat(out);
}

// Grader mode: no argument, the only /input/<id>.in goes to
// /output/<id>.out (written even when empty). Brief mode: a path
// argument filters that file to standard output.
if (process.argv[2]) {
  process.stdout.write(filter(readFileSync(process.argv[2])));
} else {
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const name = readdirSync(inDir).find((f) => f.endsWith(".in")) ?? "";
  const id = name.slice(0, -3);
  writeFileSync(`${outDir}/${id}.out`, filter(readFileSync(`${inDir}/${name}`)));
}
