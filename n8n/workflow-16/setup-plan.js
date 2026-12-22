// Setup Plan (Workflow 16): creates the Email Verification tab only if it does not exist. Never touches other tabs.
const C = $('Configuration').first().json, sheets = ($input.first().json.sheets || []).map(s => s.properties);
if (sheets.some(s => s.title === C.tab)) return [{ json: { create: false } }];
const SID = Number(C.new_sheet_id);
if (sheets.some(s => s.sheetId === SID)) throw new Error('Configuration.new_sheet_id is already used by another tab.');
const COLS = ['Application ID', 'Company', 'Job Title', 'Score', 'Job URL', 'Manual Email', 'Evidence URL', 'Application Instructions', 'Verification Decision', 'Status'];
const WIDTHS = [150, 200, 280, 70, 300, 230, 300, 280, 280, 340];
const NOTES = { 'Manual Email': 'The application address exactly as the employer publishes it. One address.', 'Evidence URL': 'The page where you saw the address.',
  'Application Instructions': 'What the employer asks for (documents, file size, subject). For your own check of the draft.',
  'Verification Decision': 'Choose "Confirmed - email application allowed" only if you saw the address on the employer page or posting and applications by e-mail are accepted.', Status: 'Filled by the agent.' };
const rgb = (r, g, b) => ({ rgbColor: { red: r / 255, green: g / 255, blue: b / 255 } }), HDR = rgb(31, 42, 68), N = 1001;
const all = (c0, c1, r0 = 1) => ({ sheetId: SID, startRowIndex: r0, endRowIndex: N, startColumnIndex: c0, endColumnIndex: c1 });
const requests = [
  { addSheet: { properties: { sheetId: SID, title: C.tab, gridProperties: { rowCount: N, columnCount: COLS.length, frozenRowCount: 1 } } } },
  { repeatCell: { range: all(0, COLS.length), cell: { userEnteredFormat: { textFormat: { fontFamily: 'Roboto', fontSize: 10 }, horizontalAlignment: 'LEFT', verticalAlignment: 'TOP', wrapStrategy: 'CLIP' } },
    fields: 'userEnteredFormat(textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)' } },
  { updateCells: { start: { sheetId: SID, rowIndex: 0, columnIndex: 0 }, fields: 'userEnteredValue,note,userEnteredFormat(backgroundColorStyle,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)',
    rows: [{ values: COLS.map(c => ({ userEnteredValue: { stringValue: c }, ...(NOTES[c] ? { note: NOTES[c] } : {}), userEnteredFormat: { backgroundColorStyle: HDR, horizontalAlignment: 'LEFT', verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP',
      textFormat: { fontFamily: 'Roboto', fontSize: 10, bold: true, foregroundColorStyle: rgb(255, 255, 255) } } })) }] } },
  { addBanding: { bandedRange: { range: all(0, COLS.length, 0), rowProperties: { headerColorStyle: HDR, firstBandColorStyle: rgb(255, 255, 255), secondBandColorStyle: rgb(243, 246, 250) } } } },
  { setBasicFilter: { filter: { range: all(0, COLS.length, 0) } } },
  { setDataValidation: { range: all(8, 9), rule: { condition: { type: 'ONE_OF_LIST', values: ['Pending', 'Confirmed - email application allowed', 'No email application', 'Skip'].map(v => ({ userEnteredValue: v })) }, strict: true, showCustomUi: true } } },
  { addConditionalFormatRule: { index: 0, rule: { ranges: [all(5, 9)], booleanRule: { condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=$I2="Pending"' }] }, format: { backgroundColorStyle: rgb(255, 251, 234) } } } } },
  // finished (Draft Created or submitted, Tracking Status of Workflow 15): whole row green, added last at index 0 so it wins over Pending
  { addConditionalFormatRule: { index: 0, rule: { ranges: [all(0, COLS.length)], booleanRule: { condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=REGEXMATCH($J2, "^(Draft Created|Applied|Response Received|Interview|Rejected|Offer Received|Follow-up Required)$")' }] }, format: { backgroundColorStyle: rgb(217, 234, 211) } } } } },
  ...WIDTHS.map((w, i) => ({ updateDimensionProperties: { range: { sheetId: SID, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: w }, fields: 'pixelSize' } }))
];
if (JSON.stringify(requests).match(/"sheetId":(\d+)/g).some(m => Number(m.split(':')[1]) !== SID)) throw new Error('Setup request touches another tab: stopped.');
return [{ json: { create: true, body: { requests } } }];
