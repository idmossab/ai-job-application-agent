
// Setup Plan (Workflow 14): creates the Document Review tab only if it does not exist. Never touches other tabs.
const C = $('Configuration').first().json;
const sheets = ($input.first().json.sheets || []).map(s => s.properties);
const tab = sheets.find(s => s.title === C.review_tab);
if (tab) return [{ json: { create: false, sheetId: tab.sheetId } }];
const SID = Number(C.new_sheet_id);
if (sheets.some(s => s.sheetId === SID)) throw new Error('Configuration.new_sheet_id is already used by another tab.');
const COLS = ['Application ID', 'Company', 'Job Title', 'Match Score', 'Document Version', 'Delivery Method', 'Recipient Email', 'Application URL',
  'Cover Letter Path', 'CV Path', 'Email Preview', 'Validation Status', 'Review Decision', 'User Notes', 'Decision Date', 'Document Fingerprint', 'Delivery Status'];
const WIDTHS = [150, 180, 230, 90, 90, 170, 200, 260, 300, 300, 320, 260, 130, 220, 170, 200, 280];
const rgb = (r, g, b) => ({ rgbColor: { red: r / 255, green: g / 255, blue: b / 255 } });
const HDR = rgb(31, 42, 68), N = 1001, all = (c0, c1, r0 = 1) => ({ sheetId: SID, startRowIndex: r0, endRowIndex: N, startColumnIndex: c0, endColumnIndex: c1 });
const GREEN = [rgb(206, 234, 214), rgb(13, 101, 45)], LGREEN = [rgb(230, 244, 234), rgb(19, 115, 51)], YELLOW = [rgb(255, 244, 206), rgb(122, 90, 0)],
  RED = [rgb(250, 210, 207), rgb(165, 14, 14)], ORANGE = [rgb(255, 224, 178), rgb(138, 75, 0)], GREY = [rgb(232, 234, 237), rgb(60, 64, 67)];
const rules = [];
const rule = (range, condition, [bg, fg]) => rules.push({ range, condition, bg, fg });
rule(all(3, 4), { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=AND(ISNUMBER($D2),$D2>=85)' }] }, GREEN);
rule(all(3, 4), { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=AND(ISNUMBER($D2),$D2>=75,$D2<85)' }] }, LGREEN);
rule(all(3, 4), { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=AND(ISNUMBER($D2),$D2>=60,$D2<75)' }] }, YELLOW);
rule(all(3, 4), { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=AND(ISNUMBER($D2),$D2<60)' }] }, RED);
rule(all(11, 12), { type: 'TEXT_STARTS_WITH', values: [{ userEnteredValue: 'VALID' }] }, GREEN);
rule(all(11, 12), { type: 'TEXT_STARTS_WITH', values: [{ userEnteredValue: 'MANUAL_REVIEW' }] }, ORANGE);
rule(all(11, 12), { type: 'TEXT_STARTS_WITH', values: [{ userEnteredValue: 'REJECTED' }] }, RED);
rule(all(12, 13), { type: 'TEXT_EQ', values: [{ userEnteredValue: 'Approve' }] }, GREEN);
rule(all(12, 13), { type: 'TEXT_EQ', values: [{ userEnteredValue: 'Regenerate' }] }, ORANGE);
rule(all(12, 13), { type: 'TEXT_EQ', values: [{ userEnteredValue: 'Skip' }] }, GREY);
rule(all(12, 13), { type: 'TEXT_EQ', values: [{ userEnteredValue: 'Pending' }] }, YELLOW);
rules.push({ range: all(12, 14), condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: '=$A2<>""' }] }, bg: rgb(255, 251, 234) });
const requests = [
  { addSheet: { properties: { sheetId: SID, title: C.review_tab, gridProperties: { rowCount: N, columnCount: COLS.length, frozenRowCount: 1 } } } },
  { repeatCell: { range: all(0, COLS.length), cell: { userEnteredFormat: { textFormat: { fontFamily: 'Roboto', fontSize: 10 }, horizontalAlignment: 'LEFT', verticalAlignment: 'TOP', wrapStrategy: 'CLIP' } },
    fields: 'userEnteredFormat(textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)' } },
  { updateCells: { start: { sheetId: SID, rowIndex: 0, columnIndex: 0 }, fields: 'userEnteredValue,userEnteredFormat(backgroundColorStyle,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)',
    rows: [{ values: COLS.map(c => ({ userEnteredValue: { stringValue: c }, userEnteredFormat: { backgroundColorStyle: HDR, horizontalAlignment: 'LEFT', verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP',
      textFormat: { fontFamily: 'Roboto', fontSize: 10, bold: true, foregroundColorStyle: rgb(255, 255, 255) } } })) }] } },
  { addBanding: { bandedRange: { range: all(0, COLS.length, 0), rowProperties: { headerColorStyle: HDR, firstBandColorStyle: rgb(255, 255, 255), secondBandColorStyle: rgb(243, 246, 250) } } } },
  { setBasicFilter: { filter: { range: all(0, COLS.length, 0) } } },
  { setDataValidation: { range: all(12, 13), rule: { condition: { type: 'ONE_OF_LIST', values: ['Pending', 'Approve', 'Regenerate', 'Skip'].map(v => ({ userEnteredValue: v })) }, strict: true, showCustomUi: true } } },
  ...rules.map((r, i) => ({ addConditionalFormatRule: { index: i, rule: { ranges: [r.range], booleanRule: { condition: r.condition,
    format: Object.assign({ backgroundColorStyle: r.bg }, r.fg ? { textFormat: { foregroundColorStyle: r.fg } } : {}) } } } })),
  ...WIDTHS.map((w, i) => ({ updateDimensionProperties: { range: { sheetId: SID, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: w }, fields: 'pixelSize' } }))
];
// Safety: every request targets only the new tab.
if (JSON.stringify(requests).match(/"sheetId":(\d+)/g).some(m => Number(m.split(':')[1]) !== SID)) throw new Error('Setup request touches another tab: stopped.');
return [{ json: { create: true, sheetId: SID, body: { requests } } }];