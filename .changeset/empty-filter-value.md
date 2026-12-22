---
"lens": patch
---

An empty or whitespace-only numeric parameter is no longer read as zero. `/screener?price_max=`, `/screener?limit=` and `/book/...?depth=` (and `step=`) now return a 400 naming the parameter instead of filtering by, clamping from, or using a zero the caller never sent. A real `0` still works everywhere it did, and the MCP screener filters reject an empty string the same way while JSON numbers are unchanged.
