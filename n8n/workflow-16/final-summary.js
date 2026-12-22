// Final Summary (Workflow 16). No e-mail addresses.
const P = $('Build Plan').first().json, G = $('Guard Changes').first().json;
let v = null; try { v = $('Validate Sync').first().json; } catch (e) { v = null; }
return [{ json: { confirmed_key: P.confirmed_key, counts: { open: P.open.length, confirmed: P.records.length, added: P.patches.filter(p => p.create && G.written.some(w => w.id === p.id)).length, updated: G.written.length, skipped: G.skipped.length }, validation: v } }];
