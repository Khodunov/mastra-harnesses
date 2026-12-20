---
"@mastra/codex": minor
---

Added `CodexAppServerAgent` for incremental text streaming, turn steering, and approval handling with a compatible Codex executable. Use the same Studio catalog and workflow registration as `CodexSDKAgent`.

```ts
import { CodexAppServerAgent } from "@mastra/codex"

const editor = new CodexAppServerAgent({
  id: "editor",
  description: "Review drafts",
  server: { executable: "codex" },
})
```
