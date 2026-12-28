---
title: "Publish a one-page count with a checked formula"
who: Sam
types: [typst]
covers:
  - "apps/web/src/documents/modes/typst/**"
  - "apps/web/src/documents/modes/source/**"
  - "packages/docs-source/src/typst.ts"
  - "packages/docs-source/src/source.ts"
  - "crates/typst-wasm/src/**"
needs: []
minutes: 10
---

## Setup
Create a Typst paper. Replace the main source with these lines and show the preview alongside it.

```typst
= Morning count

Meet on Friday.

$ (96 - 80) / 80 = 20% $
```

## Steps
1. Rename the paper `Morning trips`. With real keys type ` at East gate` before the sentence's period, pausing after `East` and `gate` to watch the rendering. Do not paste this edit.
2. Put the caret in the formula, click `Friday` in the preview and inspect the new insertion point. Click the heading in source and locate its mark in the preview.
3. Delete the closing dollar sign. Follow the diagnostic to source and try exporting PDF while the error remains.
4. Restore exactly one closing dollar sign. Reopen the paper, export a fresh PDF and inspect it locally.

## Must hold
- On screen the sentence updates at both pauses without a manual refresh. The preview click takes the caret to the sentence and the source click marks the heading.
- The diagnostic points to the formula in the main file. Any old rendering is identified as stale. No successful PDF export is offered from the broken version.
- After repair the error clears. The reopened preview and one-page PDF show the heading, `Meet on Friday at East gate.` and a fraction with numerator 96 − 80, denominator 80 and result 20%.

## Evidence
Record the preview delay, both navigation targets, diagnostic line, attempted export outcome and repaired PDF.
