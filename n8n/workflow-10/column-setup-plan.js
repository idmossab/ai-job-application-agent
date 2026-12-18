// Column Setup Plan (Workflow 10, Step 10H): appends missing delivery columns to the Review Queue header, once.
// Existing columns and all data rows stay untouched; Selected Channel gets an EMAIL / PORTAL dropdown.
const NEW = ['Verification Status', 'Available Channels', 'Verified Application Email', 'Preferred Channel', 'Official Vacancy URL', 'Attachment Requirements', 'Selected Channel'];
const tab = ($input.first().json.sheets || []).find(s => s.properties.title === 'Review Queue');
if (!tab) throw new Error('Review Queue tab not found.');
const values = ((((tab.data || [])[0] || {}).rowData || [])[0] || {}).values || [], header = values.map(v => String(v.formattedValue || ''));
while (header.length && !header[header.length - 1]) header.pop();
if (!header.includes('Review Fingerprint')) throw new Error('Unexpected Review Queue header: stopped.');
const missing = NEW.filter(c => !header.includes(c));
if (!missing.length) return [{ json: { create: false } }];
const sheetId = tab.properties.sheetId, rows = tab.properties.gridProperties.rowCount, start = header.length, src = header.indexOf('Review Fingerprint');
const range = (r0, r1, c0, c1) => ({ sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
const extra = start + missing.length - tab.properties.gridProperties.columnCount, requests = [];
if (extra > 0) requests.push({ appendDimension: { sheetId, dimension: 'COLUMNS', length: extra } });
requests.push({ copyPaste: { source: range(0, rows, src, src + 1), destination: range(0, rows, start, start + missing.length), pasteType: 'PASTE_FORMAT' } },
  { updateCells: { start: { sheetId, rowIndex: 0, columnIndex: start }, fields: 'userEnteredValue', rows: [{ values: missing.map(c => ({ userEnteredValue: { stringValue: c } })) }] } });
const sel = missing.indexOf('Selected Channel');
if (sel >= 0) requests.push({ setDataValidation: { range: range(1, rows, start + sel, start + sel + 1), rule: { condition: { type: 'ONE_OF_LIST', values: ['EMAIL', 'PORTAL'].map(v => ({ userEnteredValue: v })) }, strict: true, showCustomUi: true } } });
return [{ json: { create: true, missing, body: { requests } } }];