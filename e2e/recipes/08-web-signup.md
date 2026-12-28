---
title: "Share a responsive signup page with a working button"
who: Sam
types: [web]
covers:
  - "apps/web/src/documents/modes/web/**"
  - "apps/web/src/documents/modes/source/**"
  - "packages/docs-source/src/web.ts"
  - "packages/docs-source/src/page.ts"
  - "apps/web/public/doc-frame.html"
  - "apps/web/src/documents/SelectionActions.tsx"
needs: []
minutes: 12
---

## Setup
Create a web page, rename it `Shift signup` and show this HTML beside its preview. Replace all starter content.
```html
<!doctype html><html><head><title>Signup</title><style>
body{background:lightgreen}@media(min-width:600px){body{background:orange}}@media(min-width:950px){body{background:lightblue}}
</style></head><body><h1>Friday volunteers</h1>
<p>Meet at East gate.</p>
<button onclick="this.textContent='Joined'">Join</button>
</body></html>
```

## Steps
1. With real keys, without pasting, add ` wanted` to the heading in source. Watch the preview. Check phone, tablet and desktop widths.
2. In **Select elements and text**, click Join, locate its source and comment `Can we show the time?`. Double-click the paragraph, change East to West and accept with Return.
3. Choose **Use the page** and click Join. Inspect the button source. Insert `<script>const seats = ;</script>` on its own line before the closing body tag and follow the error to source.
4. Remove that line. Reopen the page, export a single HTML file, open it locally and use the button.

## Must hold
- The preview updates without refresh. Phone is green, tablet orange and desktop blue. All three show the complete heading and button.
- Selecting the button highlights its source and anchors the comment there without running the handler. The paragraph edit writes `West gate` to source once.
- Using the page shows `Joined` without rewriting the original label in source. The error identifies the inserted line and clears on repair.
- Reopened preview and local file start with `Join`, show `Friday volunteers wanted` and `West gate`, and switch to `Joined` on activation.

## Evidence
Keep the three width views, selection and comment, before/after source, diagnostic line and exported file.
