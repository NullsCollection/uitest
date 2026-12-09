# Security

## Reporting a problem

Please don't open a public issue for a security problem. Report it privately instead:
**Security** tab → **Report a vulnerability** on [the GitHub repo](https://github.com/NullsCollection/uitest/security).

Say what you called (the tool and its arguments, with secrets taken out), what happened, and what you expected.
This is a small project, so a fix may take a little while, but every report gets read.

## Supported versions

Only the newest release gets fixes. uitest is still `0.x`.

## What counts

uitest runs on your machine and sends nothing anywhere by itself. These are bugs worth reporting:

- A secret showing up in a report, a log line, a saved test or a file that git would commit. Values from
  `{ env: "NAME" }` should always show as `$NAME`.
- Saved logins (`.uitest/auth/`) or traces ending up somewhere they shouldn't, like a committed file.
- Basic Auth credentials sent to a site other than your app.

## Not a bug

- **Configs run as code.** `uitest.config.ts` and `fn` steps are run like any JS config file. Only use configs you trust.
- **The AI sees the results.** Reports and screenshots go to your AI client and its model. A screenshot shows whatever
  is on the page.
- Text typed straight into a step (not through `{ env }`) isn't treated as a secret.

More in the [Privacy](README.md#privacy) section of the README.
