---
'lens': patch
---

MCP: a tool result or an upstream body cut at the byte limit no longer ends with a broken character. When the limit falls inside a multi-byte character, that character is dropped; it used to be replaced with U+FFFD, which also took the text over the limit.
