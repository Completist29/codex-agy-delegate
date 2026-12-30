---
name: agy-settings
description: Check AGY Delegate installation, Antigravity CLI compatibility and role preferences. Open settings only when asked. 检查个人版环境和打开角色设置。
---

Use the installed plugin root two directories above this skill. Run `node server/cli-runtime.mjs --doctor` and `node server/options.mjs list` for offline diagnosis. The expected output is verified CLI, available observer and temporary root. Configuration alone does not check login. Use agy_personal's agy_status for the active role mapping. Never check a real account by sending a prompt without permission.

On a language change request, open the settings panel. Use the top-right selector, save and reconnect. Do not edit preferences directly. The default is 简体中文. A user can switch to English. Confirmation phrases and error codes remain unchanged.

If the user requests model settings, open `node server/settings-ui.mjs --open`. For runtime setup show the user `node server/options.mjs find` and `node server/options.mjs cli "ABSOLUTE_PATH_TO_AGY_EXE"`. The user confirms settings in a trusted terminal. Explain that optional toggles and role settings are separate. Never answer trusted prompts or change approval files. Direct users to docs/workspaces.md in the installation source for project registration, read-only task approval and revocation. Developer tasks are unavailable in 0.2.1.
