---
'@mastra/claude': minor
---

`ClaudeSDKAgent` now reports its Claude-side configuration to Mastra. `listSkills()` / `getSkill()` read the `SKILL.md` packages from the project's `.claude/skills`, local plugins and the new `skillsDirs` option. `listTools()` lists Claude's built-in tools and MCP servers. `attachWorkflows()` / `listWorkflows()` let an agent declare the workflows it can invoke. All display-only: execution stays in the Claude loop.
