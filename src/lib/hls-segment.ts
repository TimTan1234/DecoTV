const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const IEND = Buffer.from('0000000049454e44ae426082', 'hex');
const MAX_PNG = 4096;
const PACKET = 188;
const PROBE_SIZE = MAX_PNG + 2 * PACKET + 4;

// Follow PNG chunk boundaries. Never search arbitrary payloads for sync bytes.
function tsOffset(data: Buffer): number | null {
  let offset = 0;
  if (data.subarray(0, PNG.length).equals(PNG)) {
    if (
      data.length < 33 ||
      data.readUInt32BE(8) !== 13 ||
      data.toString('latin1', 12, 16) !== 'IHDR'
    )
      return null;
    offset = PNG.length;
    let hasImage = false;
    while (true) {
      if (offset + 12 > data.length) return null;
      const end = offset + 12 + data.readUInt32BE(offset);
      if (end > MAX_PNG || end > data.length) return null;
      const type = data.toString('latin1', offset + 4, offset + 8);
      if (type === 'IDAT') hasImage = true;
      if (type === 'IEND') {
        if (!hasImage || !data.subarray(offset, end).equals(IEND)) return null;
        offset = end;
        break;
      }
      offset = end;
    }
  }
  for (let i = offset; i <= offset + 2 * PACKET; i += PACKET) {
    if (i + 4 > data.length || data[i] !== 0x47 || !(data[i + 3] & 0x30))
      return null;
  }
  return offset;
}

/** Inspect only a bounded prefix, then resume streaming with backpressure. */
export async function normalizeHlsSegment(
  body: ReadableStream<Uint8Array>,
  headers: Headers,
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const prefix = Buffer.alloc(PROBE_SIZE);
  let size = 0;
  let tail: Uint8Array | undefined;
  while (size < PROBE_SIZE) {
    const { value, done } = await reader.read();
    if (done) break;
    const count = Math.min(value.length, PROBE_SIZE - size);
    prefix.set(value.subarray(0, count), size);
    size += count;
    if (count < value.length) tail = value.subarray(count);
    if (size && prefix[0] !== PNG[0] && prefix[0] !== 0x47) break;
    if (prefix[0] === 0x47 && size >= 2 * PACKET + 4) break;
  }
  const offset = tsOffset(prefix.subarray(0, size));
  if (offset !== null) headers.set('Content-Type', 'video/mp2t');
  if (offset) {
    const length = Number(headers.get('Content-Length'));
    if (Number.isSafeInteger(length) && length >= size)
      headers.set('Content-Length', String(length - offset));
    else headers.delete('Content-Length');
    headers.set('Accept-Ranges', 'none');
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (size) controller.enqueue(prefix.subarray(offset ?? 0, size));
      if (tail) controller.enqueue(tail);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
