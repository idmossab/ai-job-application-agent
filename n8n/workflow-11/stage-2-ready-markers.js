// Turns Guard Export's files2 into binary items for the Write node. Returns a marker item when there is nothing to write.
const g = $('Guard Export').first().json;
if (!g.files2.length) return [{ json: { none: true } }];
return g.files2.map(f => ({ json: { path: f.path }, binary: { data: { data: Buffer.from(f.content, 'utf8').toString('base64'),
  mimeType: f.path.endsWith('.json') ? 'application/json' : 'text/plain', fileName: f.path.split('/').pop() } } }));