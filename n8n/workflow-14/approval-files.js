
// Approval Files: one binary item per planned write (only reached when approval_files_enabled = true).
return $('Approval File Plan').first().json.writes.map(w => ({ json: { path: w.path, kind: w.kind, application_id: w.application_id },
  binary: { data: { data: Buffer.from(JSON.stringify(w.json, null, 2) + '\n', 'utf8').toString('base64'), mimeType: 'application/json', fileName: 'document-approval.json' } } }));