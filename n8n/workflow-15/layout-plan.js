// Layout Plan (Workflow 15): one-time additions in the existing style. Adds six columns after Notes and the tracking statistics in the
// empty Dashboard area B20:C29. Existing cells, formulas, charts and dropdowns stay as they are.
const NEW = ['Tracking Status', 'Delivery Channel', 'Submission Confirmation', 'Last Response Date', 'Tracking Alert', 'Tracking Key'], WIDTH = [190, 120, 190, 130, 320, 120];
const tested = $('Build Tracking Plan').first().json.self_tests.failed;
if ($('Configuration').first().json.dry_run === false && tested.length) throw new Error('Self-tests failed (' + tested.join(', ') + '): nothing written.');
const V = $('Read Sheets').first().json.valueRanges, valuesOf = n => (V.find(v => String(v.range).replace(/'/g, '').startsWith(n + '!')) || {}).values || [];
const L = $('Read Layout').first().json.sheets || [], tab = n => L.find(s => s.properties.title === n), A = tab('Applications'), B = tab('Dashboard');
if (!A || !B) throw new Error('Applications or Dashboard tab not found.');
const header = (valuesOf('Applications')[0] || []).map(String), have = NEW.filter(c => header.includes(c)), requests = [];
if (have.length && have.length !== NEW.length) throw new Error('Only some tracking columns exist: ' + have.join(', ') + '. Nothing changed.');
const full = have.length ? header : header.concat(NEW), col = n => full.indexOf(n), sid = A.properties.sheetId, N = A.properties.gridProperties.rowCount;
const letter = i => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + i % 26);
const rng = (id, r0, r1, c0, c1) => ({ sheetId: id, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
const rgb = (r, g, b) => ({ rgbColor: { red: r / 255, green: g / 255, blue: b / 255 } }), copy = (s, d) => ({ copyPaste: { source: s, destination: d, pasteType: 'PASTE_FORMAT' } });
if (!have.length) {
  const s = header.length, e = s + NEW.length, extra = e - A.properties.gridProperties.columnCount, body = c => rng(sid, 1, N, c, c + 1);
  if (extra > 0) requests.push({ appendDimension: { sheetId: sid, dimension: 'COLUMNS', length: extra } });
  requests.push(copy(rng(sid, 0, N, col('Company'), col('Company') + 1), rng(sid, 0, N, s, e)), copy(body(col('Applied Date')), body(col('Last Response Date'))),
    { updateCells: { start: { sheetId: sid, rowIndex: 0, columnIndex: s }, fields: 'userEnteredValue', rows: [{ values: NEW.map(c => ({ userEnteredValue: { stringValue: c } })) }] } });
  NEW.forEach((c, i) => requests.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: 'COLUMNS', startIndex: s + i, endIndex: s + i + 1 }, properties: { pixelSize: WIDTH[i] }, fields: 'pixelSize' } }));
  const list = (c, v) => requests.push({ setDataValidation: { range: body(col(c)), rule: { condition: { type: 'ONE_OF_LIST', values: v.map(x => ({ userEnteredValue: x })) }, strict: true, showCustomUi: true } } });
  list('Submission Confirmation', ['Submitted by Email', 'Submitted via Portal']);
  list('Response Status', ['Response Received', 'Interview', 'Rejected', 'Offer Received', 'Withdrawn']);
  for (const b of A.bandedRanges || []) if (b.range.endColumnIndex === s) requests.push({ updateBanding: { bandedRange: { bandedRangeId: b.bandedRangeId, range: { ...b.range, endColumnIndex: e } }, fields: 'range' } });
  if (A.basicFilter && A.basicFilter.range.endColumnIndex === s) requests.push({ setBasicFilter: { filter: { ...A.basicFilter, range: { ...A.basicFilter.range, endColumnIndex: e } } } });
  let index = (A.conditionalFormats || []).length;
  const rule = (c, condition, bg, fg) => requests.push({ addConditionalFormatRule: { index: index++, rule: { ranges: [body(col(c))], booleanRule: { condition, format: { backgroundColorStyle: rgb(...bg), textFormat: { bold: true, foregroundColorStyle: rgb(...fg) } } } } } });
  const eq = v => ({ type: 'TEXT_EQ', values: [{ userEnteredValue: v }] }), P = letter(col('Follow-up Date')), U = letter(col('Tracking Status')), due = [[255, 224, 178], [138, 75, 0]];
  for (const [v, bg, fg] of [['Documents Ready', [255, 244, 206], [122, 90, 0]], ['Draft Created', [232, 234, 237], [60, 64, 67]], ['Awaiting Portal Submission', [255, 244, 206], [122, 90, 0]], ['Applied', [210, 227, 252], [23, 78, 166]],
    ['Response Received', [210, 227, 252], [23, 78, 166]], ['Interview', [233, 221, 251], [91, 42, 153]], ['Rejected', [250, 210, 207], [165, 14, 14]], ['Offer Received', [206, 234, 214], [13, 101, 45]], ['Withdrawn', [218, 220, 224], [32, 33, 36]], ['Follow-up Required', ...due]]) rule('Tracking Status', eq(v), bg, fg);
  rule('Follow-up Date', { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=AND(ISNUMBER($' + P + '2),$' + P + '2<=TODAY(),OR($' + U + '2="Applied",$' + U + '2="Follow-up Required"))' }] }, ...due); // live, also between runs
  rule('Tracking Alert', { type: 'TEXT_STARTS_WITH', values: [{ userEnteredValue: 'OVERDUE' }] }, [250, 210, 207], [165, 14, 14]);
}
// Dashboard block
const D = valuesOf('Dashboard'), title = 'Application tracking', present = String((D[1] || [])[0] || '') === title;
if (!present) {
  if (D.some(r => r.some(c => String(c) !== ''))) throw new Error('Dashboard range B19:D30 is not empty: nothing changed.');
  const R = n => 'Applications!' + letter(col(n)) + '2:' + letter(col(n)), U = R('Tracking Status'), A1 = R('Applied Date'), F = R('Follow-up Date'), I = R('Interview Date'), Q = R('Last Response Date'), any = v => v.map(x => '(' + U + '="' + x + '")').join('+');
  const F8 = [['Total submitted', '=SUMPRODUCT(COUNTIF(' + U + ',{"Applied","Response Received","Interview","Rejected","Offer Received","Follow-up Required"}))+COUNTIFS(' + U + ',"Withdrawn",' + A1 + ',">0")'],
    ['Waiting for response', '=COUNTIF(' + U + ',"Applied")+COUNTIF(' + U + ',"Follow-up Required")'],
    ['Interviews', '=SUMPRODUCT(--(((' + I + '<>"")+' + any(['Interview']) + ')>0),--ISNUMBER(' + A1 + '))'], ['Rejections', '=COUNTIF(' + U + ',"Rejected")'], ['Offers', '=COUNTIF(' + U + ',"Offer Received")'],
    ['Follow-ups due', '=SUMPRODUCT(COUNTIFS(' + F + ',">0",' + F + ',"<="&TODAY(),' + U + ',{"Applied","Follow-up Required"}))'],
    ['Response rate', '=IF(C22=0,0,SUMPRODUCT(--(((' + Q + '<>"")+' + any(['Response Received', 'Interview', 'Rejected', 'Offer Received']) + ')>0),--ISNUMBER(' + A1 + '))/C22)'], ['Interview rate', '=IF(C22=0,0,C24/C22)']];
  const id = B.properties.sheetId, cell = v => ({ userEnteredValue: String(v).startsWith('=') ? { formulaValue: v } : { stringValue: v } });
  requests.push(copy(rng(id, 7, 9, 1, 3), rng(id, 19, 21, 1, 3)), copy(rng(id, 9, 17, 1, 3), rng(id, 21, 29, 1, 3)), copy(rng(id, 9, 10, 3, 4), rng(id, 27, 29, 2, 3)),
    { updateCells: { start: { sheetId: id, rowIndex: 19, columnIndex: 1 }, fields: 'userEnteredValue', rows: [[title, ''], ['Metric', 'Value'], ...F8].map(r => ({ values: r.map(v => v === '' ? {} : cell(v)) })) } });
}
return [{ json: { needed: requests.length > 0, add_columns: have.length ? [] : NEW, add_dashboard_block: !present, body: { requests } } }];