---
title: "Show a 20% increase without exaggerating it"
who: Mira
types: [slides]
covers:
  - "apps/web/src/documents/modes/slides/ChartData.tsx"
  - "apps/web/src/documents/modes/slides/Scene.tsx"
  - "apps/web/src/documents/modes/slides/Present.tsx"
  - "apps/web/src/documents/modes/slides/export.ts"
  - "packages/docs-slides/src/render/**"
  - "packages/docs-slides/src/model/**"
  - "packages/docs-slides/src/pptx/chart.ts"
needs: [agent]
minutes: 7
---

## Setup
Earlier failure — The axis started at 70, making the bar for 96 look 2.6 times as tall as the bar for 80.
Create a slide titled `Morning trips` with a single unstacked vertical bar chart. Allow enough height to measure at least 100 pixels of bar.

## Steps
1. Use one series `Trips`, categories `Before` and `After`, and values 80 and 96 respectively. Show values and deselect the chart.
2. Read the data as the agent. Inspect the editing canvas and presentation. Export a PDF locally and examine the same chart.
3. In each view measure both filled heights from their common baseline to the bar tops, excluding outlines and labels. Divide After by Before.
4. Change After to 80, reopen and compare the bars, labels and server data again.

## Must hold
- The agent's data and both on-screen views pair Before with 80 and After with 96. PDF labels and category order agree.
- The visible numeric axis includes zero at the baseline. In all three views the taller bar is 1.20 times as high as the shorter one, within 0.03 for pixel rounding.
- After the edit both values read 80 in the reopened chart and agent data. Both bars have equal height within one pixel.

## Evidence
Keep data, axis limits and tick labels, uncropped chart views, PDF page and a pair of measurements with their ratio for each rendering.
