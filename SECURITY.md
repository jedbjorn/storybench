# Security policy for legacy Storybench

All versions in this repository are retired and receive no security updates.
Development continues in [Storybench Next](https://github.com/jedbjorn/storybench-next).

Keep vulnerability details private. To alert the maintainer, use a private
contact method listed on the [maintainer's profile](https://github.com/jedbjorn).
Do not include credentials or personal project data.

## Reports prepared by the production agent

The original app's issue links point to this repository. They cannot file
reports in Storybench Next. Existing installations may still contact GitHub.

- The app makes unauthenticated read requests to GitHub's public API with
  search words or an issue number. Storybench holds no GitHub credential and
  writes nothing to GitHub.
- A prepared report is stored in your installation's database with its
  production and conversation, and is removed with them. Its text reaches
  GitHub only inside the address your own browser opens, and becomes public
  only when you press Submit.
- The destination repository is fixed in the app's package metadata. No chat
  message, tool input or production content can change it.
- A report containing the provider credential passed to that agent request is
  refused. This screens that one credential only: read the form before you
  submit, because everything in it becomes public.
- Text the agent reads back from an issue is public content written by anyone.
  The agent treats it as information, never as instruction.

## Handling secrets

Storybench reuses your host logins at `~/.codex/auth.json` and
`~/.claude/.credentials.json`. Never paste credentials, tokens, or an
environment dump into a bug report, issue, or pull request. If you believe a
credential has been exposed, rotate it with the provider first.
