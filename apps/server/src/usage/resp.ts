/** A RESP2 reply: simple string, error, integer, bulk (null when absent) or array. */
export type RespValue =
  | string
  | { error: string }
  | number
  | Buffer
  | null
  | RespValue[];

/** One command as a RESP array of bulk strings. */
export function encodeCommand(args: string[]): Buffer {
  const parts = [`*${args.length}\r\n`];
  for (const a of args) parts.push(`$${Buffer.byteLength(a)}\r\n${a}\r\n`);
  return Buffer.from(parts.join(""));
}

const INCOMPLETE = Symbol("incomplete");

/** Incremental RESP2 reader: feed chunks, get whole values back. */
export class RespParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RespValue[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: RespValue[] = [];
    for (;;) {
      const r = this.read(0);
      if (r === INCOMPLETE) break;
      out.push(r.value);
      this.buf = this.buf.subarray(r.end);
    }
    return out;
  }

  private line(at: number): { text: string; end: number } | typeof INCOMPLETE {
    const nl = this.buf.indexOf("\r\n", at);
    if (nl === -1) return INCOMPLETE;
    return { text: this.buf.toString("utf8", at + 1, nl), end: nl + 2 };
  }

  private read(
    at: number,
  ): { value: RespValue; end: number } | typeof INCOMPLETE {
    if (at >= this.buf.length) return INCOMPLETE;
    const head = this.line(at);
    if (head === INCOMPLETE) return INCOMPLETE;
    switch (String.fromCharCode(this.buf[at] ?? 0)) {
      case "+":
        return { value: head.text, end: head.end };
      case "-":
        return { value: { error: head.text }, end: head.end };
      case ":":
        return { value: Number(head.text), end: head.end };
      case "$": {
        const n = Number(head.text);
        if (n < 0) return { value: null, end: head.end };
        if (this.buf.length < head.end + n + 2) return INCOMPLETE;
        return {
          value: Buffer.from(this.buf.subarray(head.end, head.end + n)),
          end: head.end + n + 2,
        };
      }
      case "*": {
        const n = Number(head.text);
        if (n < 0) return { value: null, end: head.end };
        const items: RespValue[] = [];
        let end = head.end;
        for (let i = 0; i < n; i++) {
          const item = this.read(end);
          if (item === INCOMPLETE) return INCOMPLETE;
          items.push(item.value);
          end = item.end;
        }
        return { value: items, end };
      }
      default:
        throw new Error("resp_protocol_error");
    }
  }
}
