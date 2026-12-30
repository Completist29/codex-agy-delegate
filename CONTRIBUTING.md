# Contributing

Use [简体中文](README.md) or [English](README.en.md) to set up a local copy. Keep both guides in sync, including commands and access restrictions.

Run the offline suite from the repository root on Windows with Node.js 24 and PowerShell 7.

```powershell
node --test --test-concurrency=1 "tests/*.test.mjs"
```

Use temporary, synthetic fixtures. Cover failure and cancellation paths. No tests should need real credentials, a network connection to a model, any private project or a live account. A CLI version change requires a new digest review and protocol, permission and cancellation checks.

Keep profiles, private paths, authorization files, credentials, service logs, screenshots, archives and executables out of changes. Follow the [security guide](SECURITY.md) for sensitive issues. Only contribute work you have the right to share. Preserve the [MIT License](LICENSE) and copyright notice when distributing copies.
