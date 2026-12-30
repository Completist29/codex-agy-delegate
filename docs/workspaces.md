# Windows personal workspaces

Personal workspace access starts disabled. Without a local registration and task approval, delegation can use the prompt and other explicitly supplied input only. A workspace reference is an opaque ID beginning with `ws-`. It gives no access by itself.

Version 0.2.1 supports read-only tasks, unapplied proposals, project role rules and separately approved pictures. Enable the images option before using pictures.

## Registration and task approval

Run these commands yourself in a trusted, interactive Windows terminal, from the plugin directory containing `server`. The account running the plugin service must be the account that owns the local settings. Protect that account and the settings directory from other users and untrusted software. Anyone who controls the same account and its settings can act as that account.

```powershell
$project = Read-Host 'Absolute path to the project directory'
node server/personal-cli.mjs register "$project"
```

Use the directory's actual spelling. Register a dedicated directory on a local fixed drive. Enter `REGISTER UNPROTECTED` only after confirming that the directory is ordinary and unprotected and that you can send approved contents to Antigravity. The personal file service relies on this personal confirmation. It rejects Windows objects such as symbolic links, junctions, hard-linked files, EFS files, and offline placeholders. Windows attributes do not establish the absence of every third-party protection, so a failed or uncertain check should leave access disabled.

Example one-time `tester` approval in `task.json`. Replace the sample workspace ID and request ID with the ones from registration and the task's routing check.

```json
{
  "workspaceRef": "ws-00000000000000000000000000000000",
  "requestId": "sample-task-01",
  "role": "tester",
  "root": "src",
  "extensions": [".mjs"],
  "windows": [{ "path": "form.mjs", "start": 12, "end": 61 }],
  "minutes": 20
}
```

Paths in approval files use forward slashes. `root` is relative to the registered directory and defaults to `.`. Window paths are relative to `root`, and their bounds are one-based and inclusive. A one-time `explorer`, `tester`, or `librarian` approval requires explicit windows. `advisor` provides a consultation and can use explicit windows or an approved read root. `fixer` requires exact windows and a `writeSet` of up to three window-covered file paths. A fixer returns a proposal that the service rereads within those same windows. Model-facing calls take the returned `workspaceRef` and `scopeRef`, the matching request ID and purpose, and the role for execution. Fixer calls also supply the matching `writeSet`.

Save the JSON outside your project and outside the plugin directory. After reviewing it, run the following in the same terminal.

```powershell
$task = Read-Host 'Absolute path to the reviewed task JSON file'
node server/personal-cli.mjs issue "$task"
```

Type `ISSUE TASK` after checking the printed scope, request, model, and expiry. A task expires after 30 minutes by default, up to 60 minutes, and can be claimed only once. Registration and issuance never run a project command. If you need to examine the local records or withdraw access, use the following commands.

```powershell
node server/personal-cli.mjs inspect <workspace-ref> [rule-or-task-ref]
node server/personal-cli.mjs revoke <workspace-ref> [rule-task-or-image-ref]
```

Replace the angle-bracket placeholders before running these commands. Omitting the reference on `revoke` withdraws the whole registration. Local revocation and file drift stop subsequent reads and verifications. Information already transmitted remains with the recipient.

## Directory limits

Read access checks the entire absolute path, including ancestors above the registered project. Names such as `build`, `cache`, `dist`, `vendor`, `obj`, `node_modules` and `x64` are excluded, regardless of case. A registration can succeed while a later read returns `EVIDENCE_DENIED`. Check the path and the approved scope. Do not disable access checks.

The offline tests create synthetic projects below the process temporary directory. If the temporary directory has an excluded ancestor, use a dedicated ordinary temporary directory for the test process. You can check the path with `node -p "require('node:os').tmpdir()"`.

## Document reviews

For an advisor task, you can select one to sixteen explicitly named ordinary text files. In the example below, replace both sample IDs and the path with the current registration, the preview request and your actual relative document name. Save the JSON outside the project and run the same issue command as above in your own trusted terminal.

```json
{
  "workspaceRef": "ws-00000000000000000000000000000000",
  "requestId": "example-design-review",
  "role": "advisor",
  "root": "notes",
  "documents": ["release-plan.md"],
  "extensions": [".md"],
  "minutes": 20
}
```

Use paths relative to the approved read root. The document list intersects role rules, exclusions, supported text formats and identities. It cannot be mixed with windows or a write set. Each listed document is authorized for reading by this task, including a local relevance scan. Its siblings stay out of scope. Use windows instead when only specific lines are approved. Directory approvals only support bounded excerpts for a consultation. A user-requested full review needs a task with documents. Other roles retain their own restrictions. A new document task uses schema 2. Older clients reject it on rollback. Existing grants retain their original scope.

The host previews the mode locally using agy_status and sends an approved task through agy_submit with purpose consult and no role. The question contains the problem, not the file contents or a local credential. For key excerpts, omitting the first offset searches at most two local windows per named file for relevant terms. More distant information can require a targeted search. The excerpt budget is 40 lines per page and 120 lines or 24 KiB across the task. Full reviews use a maximum of 4 KiB of body text per page. The service skips previously returned ranges and may retain one verified unsent tail for up to 20 seconds. File identity and permission are rechecked on reuse.

Inspect result.reading.deliveryComplete for line coverage and result.reading.complete for both coverage and page-end acknowledgments. Each full page has a short random marker after its content. The service checks and strips the model's acknowledgment footer. This verifies visibility of the markers, not correctness of conclusions. Oversized lines, truncated content, missing markers or exhausted budgets may prevent confirmation. Review the cited lines independently. Check closure.unsupportedDiscovery separately from relayDenied. The former records an unsupported pre-initialization probe, with no workspace access.

## Role rules and pictures

Use `$rule = Read-Host 'Absolute path to the rule JSON file'` and run `node server/personal-cli.mjs trust "$rule"` to create an optional rule for one role in one project. The rule JSON uses `workspaceRef`, `role`, optional `root`, `extensions`, `exclude`, and `days`. The default duration is 30 days, with a 90-day maximum. An exclusion is a name or a project-relative subtree. Check the model and scope and type `TRUST ROLE`. Include the returned `ruleRef` in each subsequent task approval. A task can narrow the rule's root and extensions and add exclusions. It still needs a fresh `ISSUE TASK` confirmation. For advisory, search, organization and test roles a Gemini rule covers supported Gemini models. Each task fixes its specific model and effort at issue time. After a change, approve a new task. Older model-specific rules keep their original model boundary.

Images have separate approval. Open and review the full image before selecting the approval file with `$imageSpec = Read-Host 'Absolute path to the image approval JSON file'` and running `node server/personal-cli.mjs approve-image "$imageSpec"`. Supply the issued `workspaceRef`, `scopeRef` and an image `path` relative to the task's read root. Type `APPROVE IMAGE` to confirm review of the visible contents and authorize sharing for that task. Supply only the returned `attachmentRef` in the task call. Approved PNG and JPEG files are checksum-bound and go through the image service. A source approval alone gives no permission to attach a picture.

## File formats and limits

Ordinary text must use UTF-8 or BOM-marked UTF-16. The reader rejects ambiguous encoding, binary data, sensitive locations, and recognizable credentials. Credential detection is supplemental. Review the approved scope before sharing. This service has no alternate file access provider.
