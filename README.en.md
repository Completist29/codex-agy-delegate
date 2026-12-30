# AGY Delegate for Codex

[简体中文](README.md) · **English**

Get a second opinion from Google Antigravity inside Codex. Start with a public question or approve specific files so AGY can check design constraints and suggest changes for you to review.

**v0.2.1 · Windows 11 · [MIT License](LICENSE)**

By default, you ask for AGY by name. Installing the plugin does not register a project, submit a consultation or edit your project files. Settings and plugin messages support English and Simplified Chinese. The default is Simplified Chinese.

## What will AGY read?

| Task | Default material | Approval needed |
| --- | --- | --- |
| Brainstorm names for a new project | Public summary | No project access |
| Compare two changes to an existing architecture | Summary and key excerpts | Specific files or line ranges, plus separate approval for screenshots |
| Review a proposal for contradictions | Full text | Each document listed by name |

AGY selects the material locally. You can also say “summary only”, “key excerpts” or “read the full document”. Selection does not enable automatic submission or expand permissions. A full review skips previously delivered ranges and checks the marker at the end of each page. Receipts help detect missing pages. Verify conclusions against the cited lines.

## Install

You need Node.js 24 or later, PowerShell 7, a version of Codex with local plugin marketplaces and a signed-in, unmodified Windows build of Antigravity CLI **1.6.4**. The plugin checks the executable against a pinned SHA-512 digest. The archive includes no CLI, accounts or sign-in credentials.

**1. Locate the CLI.** Extract the ZIP to a trusted, permanent directory. Open PowerShell 7 at the root containing `.agents` and `plugins`. Run all commands below from that directory. You do not need Git or `npm install`.

```powershell
node --version
codex --version
node .\plugins\agy-delegate\server\options.mjs find
```

**2. Confirm the executable and check compatibility.** The `find` command only lists candidates on PATH. Enter the verified full path to `agy.exe` without quotes. Review the settings and type `SAVE` yourself. An existing `AGY_CLI_PATH` environment variable takes precedence over the saved path.

```powershell
$agy = Read-Host 'Full path to agy.exe (without quotes)'
node .\plugins\agy-delegate\server\options.mjs cli "$agy"
node .\plugins\agy-delegate\server\cli-runtime.mjs --doctor
```

Look for `cliDigest` set to `verified` and both `observer` and `temporaryRoot` set to `available`. This offline check cannot verify sign-in or model quota. If you see `BINARY_CHANGED`, stop and read the [compatibility guide](docs/runtime.md). Keep verification enabled.

**3. Install in Codex.** Keep the extracted directory in place. It supplies the local marketplace.

```powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add agy-delegate@agy-community
```

## Try a consultation

Open a new Codex session. Start with “Check my AGY Delegate settings without submitting a question.” When ready, try a public question.

> Ask AGY to brainstorm three names for a community garden. Summary only, no files.

A live consultation sends the question and approved material to Google Antigravity and may consume your subscription quota. Register only ordinary, unprotected directories you have permission to share. Confirm the project and each task in your local terminal. A persistent role rule still requires a fresh task approval. Full reviews require a named `documents` list, even when a directory or line range is already approved.

Version 0.2.1 can search files, design tests and propose changes. It cannot apply patches or run project commands. Keep secrets, tokens and approval credentials out of questions, screenshots and feedback. See [project access and revocation](docs/workspaces.md), [full review receipts](docs/workspaces.md#document-reviews) and [security boundaries](SECURITY.md).

If a read returns `EVIDENCE_DENIED`, check the [directory limits](docs/workspaces.md#directory-limits). For example, any ancestor directory named `Build` blocks reads even after project registration.

## Optional settings

```powershell
node .\plugins\agy-delegate\server\options.mjs list
node .\plugins\agy-delegate\server\settings-ui.mjs --open
```

Choose **English** in the upper-right corner of the settings panel. The panel switches immediately. Click **Save** and reconnect the plugin to update tool descriptions. New command-line sessions use the saved language. **Cancel** discards changes. Resetting to defaults and saving restores Simplified Chinese.

Switching languages leaves approvals, error codes, arguments and the exact confirmation phrases unchanged. Model responses follow the language of the question. Static marketplace text does not change with this preference.

Select a model and reasoning level for each role in the panel. Feature switches are separate from model choices. Run one of these two examples, confirm the change and reconnect the plugin.

```powershell
node .\plugins\agy-delegate\server\options.mjs enable images
node .\plugins\agy-delegate\server\options.mjs disable images
```

- `images` allows separate screenshot approvals. Review each image yourself.
- `auto` makes automatic routing available. Select the roles and routing policy in the panel. Automatic consultations depend on Codex choosing the skill. Installation adds no global hooks.
- `quota` enables usage observations. Enable it before `background`. Reading Codex quota requires a recognized desktop installation. Dynamic routing stops automatic handoffs when valid readings are unavailable.
- `history` keeps local quality and rework records for up to 45 days. It is off by default. Approval and duplicate prevention records are stored separately.

## Update, roll back or uninstall

Collect outstanding results and confirm that old tasks have exited. Keep your previous archive and a settings backup. If you are retiring the plugin, [revoke project access](docs/workspaces.md#registration-and-task-approval) first. These commands remove both the plugin and its local marketplace.

```powershell
codex plugin remove agy-delegate@agy-community
codex plugin marketplace remove agy-community
```

To switch versions, reinstall from a separate directory. Uninstalling leaves `.codex/agy-delegate` in your home directory and cannot recall material already sent.

## Verify and review licensing

Run the offline tests from the root directory. They use synthetic data and make no model calls.

```powershell
node --test --test-concurrency=1 "tests/*.test.mjs"
```

[Release notes](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)

This independent community project is unaffiliated with OpenAI and Google. It calls the unmodified CLI through the [official ACP interface](https://antigravity.google/docs/ide/extensions/acp/). Use your own account and follow the [Antigravity Terms of Service](https://antigravity.google/terms/).

Project identifier: `Completist29/codex-agy-delegate`. The MIT License covers the plugin. External tools and services retain their own licenses and terms.
