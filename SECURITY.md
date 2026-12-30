# Security and privacy

## What leaves your computer

Live requests pass through the unmodified Antigravity CLI. Google Antigravity receives the question, approved excerpts or documents and any separately approved images. Only use your own account. Do not share credentials or expose the CLI as a raw model proxy. Review the [service terms](https://antigravity.google/terms/) before use.

Use ordinary, unprotected projects that you have permission to share. Keep approval files outside the project and the plugin source. Prefer narrow line ranges. A document approval allows the named file to be read, including local searches for relevant excerpts. Read each approved file and inspect every screenshot. Automated checks and OCR can miss secrets. Revoking permission stops subsequent access but cannot recall data already sent.

## Local trust

Keep the installation, marketplace, profile, settings and approval files under your control. A process running as your Windows user can alter local state. These checks assume a trusted account. Do not run untrusted plugin copies or disable the CLI digest check.

Version 0.2.1 offers read-only project access through a restricted relay. It rejects unsupported files, aliases and conflicting file views. Treat file contents and model responses as untrusted data. Check proposals before applying them yourself. The plugin retains local settings, task and authorization records after uninstall. See [project controls](docs/workspaces.md).

## Report a concern

Do not post credentials, approval IDs, project data, personal paths, screenshots or raw logs in public issues. Use synthetic reproduction steps and include only the plugin version, error code and expected behavior. Use private vulnerability reporting on the repository if enabled. If no private channel is available, request one without disclosing sensitive details.
