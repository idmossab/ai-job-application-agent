// SHA-256 over raw bytes (pure JS). File hashes are compared with metadata.json.
function sha256Bytes(data) {
  const K = [], H = [];
  let p = 0;
  for (let n = 2; p < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (p < 8) H[p] = (Math.pow(n, 1 / 2) * 4294967296) | 0;
    K[p++] = (Math.pow(n, 1 / 3) * 4294967296) | 0;
  }
  const len = data.length, total = Math.ceil((len + 9) / 64) * 64, bytes = new Uint8Array(total);
  bytes.set(data); bytes[len] = 0x80;
  const hi = Math.floor(len / 0x20000000), lo = (len * 8) >>> 0;
  for (let i = 0; i < 4; i++) { bytes[total - 8 + i] = (hi >>> (24 - 8 * i)) & 255; bytes[total - 4 + i] = (lo >>> (24 - 8 * i)) & 255; }
  const r = (x, n) => (x >>> n) | (x << (32 - n)), w = new Array(64);
  for (let o = 0; o < total; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = (bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
  }
  return H.map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
}

// Load Files: turns the files read by the previous node into one item without binary data.
// Every file gets its SHA-256; JSON files are parsed; email.txt / email.html keep their text. A missing folder gives an empty list.
const out = [];
const items = $input.all();
for (let i = 0; i < items.length; i++) {
  const b = items[i].binary && items[i].binary.data;
  if (!b) continue;
  const buf = await this.helpers.getBinaryDataBuffer(i, 'data');
  const f = { dir: String(b.directory || '').replace(/\/$/, ''), name: b.fileName, bytes: buf.length, sha256: sha256Bytes(buf) };
  if (/\.json$/.test(b.fileName)) { try { f.json = JSON.parse(buf.toString('utf8')); } catch (e) { f.parse_error = true; } }
  else if (/^email\.(txt|html)$/.test(b.fileName)) f.text = buf.toString('utf8');
  out.push(f);
}
return [{ json: { files: out } }];