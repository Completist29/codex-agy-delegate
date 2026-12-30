// Keep protocol tokens, approval phrases and content from the user or model unchanged.
const pairs = {
  "saved": [
    "已保存。请重新连接插件。咨询模型 ",
    "Saved. Reconnect the plugin. Consultation model: "
  ],
  "cancelled": [
    "已取消，保留原设置。咨询模型 ",
    "Cancelled. Settings unchanged. Consultation model: "
  ],
  "noCli": [
    "在 PATH 中未找到 agy.exe。请提供完整路径。",
    "No agy.exe found on PATH. Supply its full path."
  ],
  "apply": [
    "请核对以上设置。输入 SAVE 保存，随后重新连接插件。",
    "Review the settings above. Type SAVE to save, then reconnect the plugin."
  ],
  "applied": [
    "已保存，请重新连接插件。",
    "Saved. Reconnect the plugin."
  ],
  "settingsError": [
    "设置未更改。请检查终端、路径、CLI 版本及可用选项。启用后台采样前请先开启 quota。",
    "Settings unchanged. Check your terminal, path, CLI version and supported options. Enable quota before background sampling."
  ],
  "confirm": [
    "请核对以上信息。若同意，请输入",
    "Review the details above. To confirm, type"
  ],
  "usage": [
    "用法",
    "Usage"
  ],
  "doctor": [
    "请使用 --doctor 进行离线检查。",
    "Use --doctor to check local compatibility."
  ],
  "ready": [
    "本地运行环境检查通过。未验证登录、模型或额度。",
    "Local checks passed. Sign-in, model and quota were not checked."
  ],
  "REGISTER UNPROTECTED": [
    "我确认这是未受保护的普通本地目录，且有权将获准内容发送给 Antigravity。",
    "This is an ordinary unprotected local directory. I am authorized to share approved contents with Antigravity."
  ],
  "APPROVE IMAGE": [
    "我已打开并检查整张图片，同意为本次任务将其可见内容发送给 Antigravity。",
    "I opened and reviewed the complete image and approve sharing its visible contents with Antigravity for this task."
  ],
  "TRUST ROLE": [
    "请核对项目、角色、允许范围和有效期。任务仍需单独确认。",
    "Check the project, role, scope and expiration. Each task still needs separate approval."
  ],
  "ISSUE TASK": [
    "请核对本次任务允许共享的内容、模型和有效期。",
    "Check what this task may share, the selected model and the expiration."
  ],
  "REVOKE ACCESS": [
    "撤销后将停止后续访问，已发送的资料无法收回。",
    "Revoking access blocks future reads. It cannot recall data already sent."
  ],
  "SETTINGS_CONFLICT": [
    "另一个窗口更新了设置，请重新打开后再保存。",
    "Settings changed in another window. Reopen the panel before saving."
  ],
  "SETTINGS_BUSY": [
    "正在保存设置，请稍后重试。",
    "Settings are being saved. Try again shortly."
  ],
  "SETTINGS_LOCATION": [
    "设置文件路径不符合要求，未覆盖原文件。",
    "The settings location is unsafe. The original file was not overwritten."
  ],
  "INVALID_MODEL_SETTING": [
    "本机设置无效，未覆盖原文件。",
    "Invalid local settings. The original file was not overwritten."
  ],
  "INVALID_LANGUAGE": [
    "请选择简体中文或英语。",
    "Select Simplified Chinese or English."
  ],
  "PANEL_CONFIRM_CLAUDE": [
    "请先确认所选的 Claude 第三方模型。",
    "Confirm your choice of the third-party Claude model."
  ],
  "PANEL_FAILED": [
    "无法打开或保存设置，原配置未更改。",
    "Unable to open or save settings. No changes were made."
  ],
  "OPEN_PANEL_EXPLICITLY": [
    "请使用 --open 打开设置面板。",
    "Use --open to open the settings panel."
  ],
  "PANEL_WINDOWS_REQUIRED": [
    "设置面板仅适用于 Windows。",
    "The settings panel requires Windows."
  ],
  "RUNTIME_UNSUPPORTED": [
    "请使用 Windows 和 Node.js 24 或更高版本。",
    "Use Windows with Node.js 24 or later."
  ],
  "CLI_NOT_CONFIGURED": [
    "请先配置官方 agy.exe 的完整路径。",
    "Configure the full path to the official agy.exe first."
  ],
  "CLI_PATH_UNSAFE": [
    "请确认 CLI 位于受信的本地普通目录。",
    "Check that the CLI is in a trusted, local directory."
  ],
  "CLI_UNAVAILABLE": [
    "无法读取 CLI，请检查安装路径。",
    "Cannot read the CLI. Check the installation path."
  ],
  "BINARY_CHANGED": [
    "CLI 校验值不匹配。请检查官方版本，保留安全校验。",
    "The CLI digest does not match. Check the official build and keep verification enabled."
  ],
  "OBSERVER_UNAVAILABLE": [
    "本机运行监测不可用，请检查安装目录。",
    "Local observation is unavailable. Check the installation directory."
  ],
  "TEMP_UNAVAILABLE": [
    "无法使用本机临时目录。",
    "No usable local temporary directory."
  ],
  "INVALID_ARGUMENTS": [
    "参数无效，请核对命令或输入文件。",
    "Invalid arguments. Check the command or input file."
  ],
  "UNKNOWN_TOOL": [
    "找不到该工具。",
    "Tool not found."
  ],
  "EVIDENCE_DENIED": [
    "读取被拒绝，请检查任务授权、文件及上级目录限制。",
    "Read denied. Check the approval, file and parent directory restrictions."
  ],
  "PATH_DENIED": [
    "路径不可访问，请检查目录和文件类型。",
    "Path denied. Check the directory and file type."
  ],
  "SCOPE_DENIED": [
    "未获准访问该范围。请核对项目和任务授权。",
    "Access denied. Check the project and task approval."
  ],
  "TRUSTED_TERMINAL_REQUIRED": [
    "请本人在受信的交互式终端操作。",
    "Use a trusted interactive terminal yourself."
  ],
  "APPROVAL_DECLINED": [
    "未获得确认，本次操作已停止。",
    "Approval was declined. The operation stopped."
  ],
  "AUTH_EXPIRED": [
    "授权已过期，请重新确认范围。",
    "Approval expired. Review the scope again."
  ],
  "AUTH_REVOKED": [
    "授权已撤销或文件已改变，已停止访问。",
    "Approval was revoked or a file changed. Access stopped."
  ],
  "SCOPE_ALREADY_USED": [
    "此任务授权已经使用，请勿重复提交。",
    "This task approval has already been used. Do not resubmit."
  ],
  "GRANT_MODEL_MISMATCH": [
    "当前模型与授权不匹配，需重新确认。",
    "The selected model does not match the approval. Review it again."
  ],
  "ATTACHMENT_INVALID_IMAGE": [
    "图片无效，请检查文件类型和内容。",
    "Invalid image. Check the file type and contents."
  ],
  "ATTACHMENT_NOT_AUTHORIZED": [
    "此图片未获单独授权。",
    "This image has not been approved separately."
  ],
  "FEATURE_DISABLED": [
    "此功能未启用或本版本不支持。",
    "This feature is disabled or unavailable in this version."
  ],
  "DEVELOPER_DISABLED": [
    "此版本只读，不能运行开发任务。",
    "This read-only version does not support development tasks."
  ],
  "PERSONAL_ACCESS_FAILED": [
    "无法完成操作，请检查本机授权与路径。",
    "Operation failed. Check local approvals and paths."
  ],
  "FULL_READING_UNCONFIRMED": [
    "无法确认已读全文。请核对缺页和页尾回执。",
    "Full reading is unconfirmed. Check missing pages and page receipts."
  ],
  "DOCUMENT_SCOPE_REQUIRED": [
    "通读需要单独列出已批准的文档。",
    "Full review requires an explicit list of approved documents."
  ],
  "ORIGINAL_SCOPE_REQUIRED": [
    "请先批准要查阅的原始资料。",
    "Approve the source material first."
  ],
  "INTERNAL_ERROR": [
    "操作未完成。请核对错误码和任务状态，勿重复提交。",
    "The operation did not complete. Check the error code and task status before retrying."
  ]
};
const catalogs = [0,1].map(i=>Object.freeze(Object.fromEntries(Object.entries(pairs).map(([key,v])=>[key,v[i]]))));
export function messages(language) { return catalogs[language==='en'?1:0]; }
export function errorText(language,code,fallback='INTERNAL_ERROR') {
  const labels=messages(language);
  return Object.hasOwn(labels,code)?labels[code]:labels[fallback];
}
