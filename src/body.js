/** v3.9: streaming request-body byte limits (chunked-safe). */
export async function readBodyLimited(request, limit) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > limit) return { ok: false, status: 413 };
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch {}
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
  return { ok: true, text: new TextDecoder().decode(buf) };
}

export async function readJsonLimited(request, limit = 16384) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > limit) return { ok: false, status: 413 };
  if (!request.body) return { ok: false, status: 400 };
  const read = await readBodyLimited(request, limit);
  if (!read.ok) return read;
  try {
    return { ok: true, body: JSON.parse(read.text) };
  } catch {
    return { ok: false, status: 400 };
  }
}
