// Setup Plan (Workflow 16): creates the Email Verification tab if it does not exist, and once replaces the colour rules of all tabs by two:
// yellow = the human must enter or confirm the e-mail, green = application sent. Colour rules added later by hand stay. Backup tabs are untouched.
// Existing tab: adds the Added Date and Sent Date columns once, and the green "sent" rule of the Review Queue once.
const C = $('Configuration').first().json, sheets = ($input.first().json.sheets || []).map(s => s.properties);
const color = (r, g, b) => ({ rgbColor: { red: r / 255, green: g / 255, blue: b / 255 } }), rgb = color, HDR = rgb(31, 42, 68), N = 1001;
const COLS = ['Application ID', 'Company', 'Job Title', 'Score', 'Job URL', 'Manual Email', 'Evidence URL', 'Application Instructions', 'Verification Decision', 'Status', 'Added Date', 'Sent Date'];
const WIDTHS = [150, 200, 280, 70, 300, 230, 300, 280, 280, 340, 100, 100];
const NOTES = { 'Manual Email': 'The application address exactly as the employer publishes it. One address.', 'Evidence URL': 'The page where you saw the address.',
  'Application Instructions': 'What the employer asks for (documents, file size, subject). For your own check of the draft.',
  'Verification Decision': 'Choose "Confirmed - email application allowed" only if you read the posting, it fits, and it accepts applications by e-mail. This is your approval: documents are then prepared. Skip = not for me.', Status: 'Filled by the agent.',
  'Added Date': 'Filled by the agent: the day the row was added.', 'Sent Date': 'Filled by the agent: the Applied Date of the sent application (Applications tab).' };
const header = (sheetId, from) => ({ updateCells: { start: { sheetId, rowIndex: 0, columnIndex: from }, fields: 'userEnteredValue,note,userEnteredFormat(backgroundColorStyle,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)',
  rows: [{ values: COLS.slice(from).map(c => ({ userEnteredValue: { stringValue: c }, ...(NOTES[c] ? { note: NOTES[c] } : {}), userEnteredFormat: { backgroundColorStyle: HDR, horizontalAlignment: 'LEFT', verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP',
    textFormat: { fontFamily: 'Roboto', fontSize: 10, bold: true, foregroundColorStyle: rgb(255, 255, 255) } } })) }] } });
const widths = (sheetId, from) => WIDTHS.slice(from).map((w, k) => ({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: from + k, endIndex: from + k + 1 }, properties: { pixelSize: w }, fields: 'pixelSize' } }));
const colorRule = (sheetId, columns, formula, bg) => ({ addConditionalFormatRule: { index: 0, rule: { ranges: [{ sheetId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: columns }], booleanRule: { condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: formula }] }, format: { backgroundColorStyle: bg } } } } });
const SENT_RE = '"^(Applied|Response Received|Interview|Rejected|Offer Received|Follow-up Required)$"'; // SENT_STATES of Workflow 15
const SENT = c => '=REGEXMATCH($' + c + '2, ' + SENT_RE + ')';
// Review Queue: the Tracking Status of the same Application ID in Applications, found by header name (INDIRECT does not follow moved columns).
const RQ_SENT = '=REGEXMATCH(IFERROR(INDEX(INDIRECT("Applications!A:AZ"),MATCH($A2,INDIRECT("Applications!A:A"),0),MATCH("Tracking Status",INDIRECT("Applications!1:1"),0)),""), ' + SENT_RE + ')';
const WAITING = '=REGEXMATCH($J2, "^(Waiting|E-mail entered|Incomplete|Confirm again)")', YELLOW = color(255, 242, 168), GREEN = color(217, 234, 211);
const colors = id => [colorRule(id, COLS.length, WAITING, YELLOW), colorRule(id, COLS.length, '=$L2<>""', GREEN)]; // L = Sent Date
const found = sheets.find(s => s.title === C.tab);
if (found) {
  const tabs = $input.first().json.sheets, rulesOf = t => t.conditionalFormats || [], tab = n => tabs.find(t => t.properties.title === n) || {}, has = (n, x) => rulesOf(tab(n)).some(r => JSON.stringify(r).includes(x));
  const del = t => rulesOf(t).map(() => ({ deleteConditionalFormatRule: { sheetId: t.properties.sheetId, index: 0 } }));
  const migrated = has(C.tab, 'Confirm again'), cols = (found.gridProperties || {}).columnCount, rq = sheets.find(s => s.title === 'Review Queue'), requests = [];
  if (!migrated) {
    requests.push(...tabs.filter(t => !/ BACKUP /.test(t.properties.title)).flatMap(del));
    const apps = sheets.find(s => s.title === 'Applications');
    if (apps) requests.push(colorRule(apps.sheetId, 26, SENT('U'), GREEN)); // U = Tracking Status; Sheets moves the reference when columns move
  }
  if (cols === 10) requests.push({ appendDimension: { sheetId: found.sheetId, dimension: 'COLUMNS', length: 2 } }, header(found.sheetId, 10), ...widths(found.sheetId, 10)); // new, empty cells only
  if (!migrated || !has(C.tab, '$L2')) requests.push(...(migrated ? del(tab(C.tab)) : []), ...colors(found.sheetId));
  if (rq && (!migrated || !has('Review Queue', 'Applications!'))) requests.push(colorRule(rq.sheetId, 27, RQ_SENT, GREEN));
  return [{ json: { create: requests.length > 0, body: { requests } } }];
}
const SID = Number(C.new_sheet_id);
if (sheets.some(s => s.sheetId === SID)) throw new Error('Configuration.new_sheet_id is already used by another tab.');
const all = (c0, c1, r0 = 1) => ({ sheetId: SID, startRowIndex: r0, endRowIndex: N, startColumnIndex: c0, endColumnIndex: c1 });
const requests = [
  { addSheet: { properties: { sheetId: SID, title: C.tab, gridProperties: { rowCount: N, columnCount: COLS.length, frozenRowCount: 1 } } } },
  { repeatCell: { range: all(0, COLS.length), cell: { userEnteredFormat: { textFormat: { fontFamily: 'Roboto', fontSize: 10 }, horizontalAlignment: 'LEFT', verticalAlignment: 'TOP', wrapStrategy: 'CLIP' } },
    fields: 'userEnteredFormat(textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)' } },
  header(SID, 0),
  { addBanding: { bandedRange: { range: all(0, COLS.length, 0), rowProperties: { headerColorStyle: HDR, firstBandColorStyle: rgb(255, 255, 255), secondBandColorStyle: rgb(243, 246, 250) } } } },
  { setBasicFilter: { filter: { range: all(0, COLS.length, 0) } } },
  { setDataValidation: { range: all(8, 9), rule: { condition: { type: 'ONE_OF_LIST', values: ['Pending', 'Confirmed - email application allowed', 'No email application', 'Skip'].map(v => ({ userEnteredValue: v })) }, strict: true, showCustomUi: true } } },
  ...colors(SID),
  ...widths(SID, 0)
];
if (JSON.stringify(requests).match(/"sheetId":(\d+)/g).some(m => Number(m.split(':')[1]) !== SID)) throw new Error('Setup request touches another tab: stopped.');
return [{ json: { create: true, body: { requests } } }];
