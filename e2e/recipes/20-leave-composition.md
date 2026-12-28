---
title: "Leave a document while Pinyin is still open"
who: Lin
types: [text, web]
covers:
  - "apps/web/src/documents/OpenDocument.tsx"
  - "apps/web/src/documents/held.ts"
  - "apps/web/src/documents/modes/text/**"
  - "apps/web/src/documents/modes/web/**"
  - "packages/docs-text/src/rich/**"
  - "packages/documents/src/session.ts"
  - "packages/documents/src/local.ts"
needs: [pinyin, relay, agent]
minutes: 6
---

## Setup
Use one isolated Electron window. Run each pair with a plain textarea first and a Text document second.
- Online — save `East gate` and `Spare vests` as separate paragraphs. Test `zhongwen` immediately after `East gate`.
- Offline — use the synced Text result of [13](13-offline-merge.md) or add a third paragraph `中文` to a fresh copy of the baseline. Test `ceshi` immediately after 中文.

For the browser control replace a disposable Web page’s source with the following HTML. In the second pair replace `East gate` with `中文`. Choose **Preview** and **Use the page**.

```html
<textarea cols="40">East gate</textarea><button type="button">Leave field</button>
```

## Steps
1. Click at the end of the textarea. Type the trial’s letters with real Simplified Pinyin keys. Capture the marked text. Without Space, Return, Escape or switching input methods, click **Leave field**. Record exactly what the browser leaves there, including spaces. Restore ABC.
2. Open the Text document and confirm all paragraphs by agent read. In the offline trial only, cut the README relay and verify refusal.
3. Repeat the same keys at the indicated position. Capture the full line with the draft still marked. Click **All documents** directly, with no intervening key or focus change. Restore ABC in the library.
4. Read by ID before reopening. In the cut trial confirm the server still has the baseline, then restart the relay. Reopen, record the first view, wait for sync, reread and export Markdown.

## Must hold
- All existing text survives intact, including any previously committed 中文. Before reconnect the server has no offline edits.
- The reopened text, synced agent read and export match what was visible when leaving, including any spaces in the spelling. No extra or missing characters.

## Evidence
Keep the textarea before and after loss of focus, the last visible text, first reopen, timestamped reads and export for each pair. Compare the browser’s live field value with Pika’s result separately. Do not infer the field value from HTML source.
