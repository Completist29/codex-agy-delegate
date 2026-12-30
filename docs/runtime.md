# Windows CLI runtime

The plugin uses Windows, Node.js 24 or later, and the reviewed Windows build of Google Antigravity CLI 1.6.4. Install the CLI from your trusted source and keep the installation folder writable only by trusted principals.

Set the local path in the environment of the process that starts the plugin. Use an absolute Windows drive path to the executable. This PowerShell example affects the current shell and its child processes.

    $env:AGY_CLI_PATH = Read-Host 'Absolute path to the official agy.exe (without quotes)'

AGY_CLI_PATH takes precedence over the saved user setting. Omit the environment variable to use the path saved by the setup command in the [quick start](../README.en.md). The path must resolve directly to a local executable and can contain spaces, parentheses and non-ASCII characters. The observation hook requires Node and plugin directories free of shell expansion characters such as percent signs and exclamation marks.

From the package root, use the offline diagnostic to check the configured executable and local runtime prerequisites.

    node .\plugins\agy-delegate\server\cli-runtime.mjs --doctor

A ready result has `cliDigest` set to `verified` and `observer` and `temporaryRoot` set to `available`. The diagnostic checks the selected executable's SHA-512 digest, builds the local hook command and checks the temporary directory. The `handshake` field stays `not_checked` until a separately authorized ACP session.

- `CLI_NOT_CONFIGURED` means the host still needs an executable path.
- `CLI_PATH_UNSAFE` means the path or file is outside the supported local path contract.
- `CLI_UNAVAILABLE` means the selected executable is missing or unreadable.
- `BINARY_CHANGED` means the executable does not match the approved release. An updated CLI requires a reviewed plugin release with a new digest and protocol validation.

A live session checks the pinned executable before launch and validates its reported CLI version and ACP protocol. Each task gets a temporary workspace and profile. The observer records the model and categories of tool events. Workspace access requires matching local observation, an authorized one-time ACP tool request and a matching relay call. The host verifies process exit and temporary cleanup at shutdown.
