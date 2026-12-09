# @taskforge/cli

The `tf` command for [TaskForge](https://github.com/eder/taskforge): an open-source local-first agent runtime with planning and coding modes, durable work sessions, and a multi-agent engine that coordinates Claude Code, Codex CLI, Google Antigravity, and local Ollama through isolated Git worktrees, verification, recovery, and explicit delivery.

```bash
tf doctor              # check your environment and agent sign-in status
tf --plan              # open the V2 agent CLI in read-only planning mode
tf                     # open or continue the latest V2 coding session
tf --resume <ses-id>   # reopen a specific durable V2 session
```

Requires Node.js 22+, Git, and at least one supported coordinator or coding-agent CLI. See the [project README](https://github.com/eder/taskforge#readme), [modern agent CLI guide](https://github.com/eder/taskforge/blob/main/docs/modern-agent-cli.md), and [V2 usage guide](https://github.com/eder/taskforge/blob/main/docs/usage.md).
