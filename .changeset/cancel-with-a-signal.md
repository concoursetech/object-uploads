---
"object-uploads": minor
---

TypeScript only: `check`, `read` and `readAndDelete` take `{ signal }`, an `AbortSignal` that cancels the call, for example at your own deadline. A cancelled call raises `unavailable` at once and frees its connection to S3. `readAndDelete` deletes nothing if it is cancelled before it has read every file. Stores get the signal in `head` and `read`. A store you wrote for an earlier version works without changes.
