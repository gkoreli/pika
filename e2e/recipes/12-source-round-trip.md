---
title: "Bring an exported source file back without changing a byte"
who: Mira
types: [text, typst, web]
covers:
  - "apps/web/src/documents/transfer.ts"
  - "apps/web/src/documents/DocumentsList.tsx"
  - "apps/web/src/documents/modes/*/index.tsx"
  - "packages/docs-text/src/source.ts"
  - "packages/docs-source/src/*.ts"
  - "packages/documents/src/session.ts"
  - "workers/pika-docs/src/library-do.ts"
needs: [agent]
minutes: 7
---

## Setup
Run once per format in a private folder. Set `REF`, `A` and `B` to distinct file paths with that extension, e.g. `REF.typ`, `A.typ` and `B.typ`. Verify each path in the file dialog.
Make the reference in UTF-8 with LF endings, one blank line between these two lines and one final LF. No assets.
- `.md` — `# Shift A` then `Meet **Jo** — END-17.`
- `.typ` — `= Shift A` then `Meet *Jo* — END-17.`
- `.html` — `<!doctype html><html><head><title>Shift A</title></head><body>` then `<p>Meet Jo — END-17.</p></body></html>`

## Steps
1. Create the matching document, replace its entire source with the reference and wait for sync. Record its ID and agent read. Reopen, export the source to A and run `cmp "$REF" "$A"`.
2. Count unfiltered library entries. Import A unchanged as a new document. Count again and reread the original by ID. On refusal check for a partial copy, save the evidence and retry A in an empty disposable library.
3. On success record the copy’s ID. Inspect both ends of its source, view the result and read it as the agent.
4. Reopen the copy, export its source to B and run `cmp "$A" "$B"`. Record each exit code and run `diff -u` on any differing pair.

## Must hold
- Both byte comparisons exit 0, including whitespace, Unicode and the final newline. No normalization or trimming is applied.
- The library gains exactly one independent document on success and none on refusal. The original remains unchanged.
- In the source editor and agent read, the copy contains one heading or title and one `END-17`. Web has one doctype and no content after the closing tag except the final LF. Typst has one main file.

## Evidence
Save the reference, A, B, byte counts, comparison results, source tail and agent read. For refusals capture the exact message and resulting library, including the empty-library trial.
