
// Restore Draft Items: the planned drafts again, in the same order, for the Gmail call.
return $('Drafts To Create').all().map(i => ({ json: i.json }));