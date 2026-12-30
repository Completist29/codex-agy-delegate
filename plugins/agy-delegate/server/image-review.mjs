import { assertNoCredentials } from './credentials.mjs';
import { failure } from './policy.mjs';

// The worker receives only the sanitized pixels on stdin and uses local WinRT
// language packs. Its OCR output stays on a private pipe for credential checks.
export const recognizeImage = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapAlphaMode,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
      $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
  } | Select-Object -First 1

  function Get-WinRtResult($operation, [Type]$resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
  }

  $source = [IO.MemoryStream]::new()
  [Console]::OpenStandardInput().CopyTo($source)
  $source.Position = 0
  $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($source)
  $decoder = Get-WinRtResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  if ($decoder.PixelWidth -gt $max -or $decoder.PixelHeight -gt $max) { throw 'Image exceeds OCR limits' }

  $bitmap = Get-WinRtResult ($decoder.GetSoftwareBitmapAsync(
    [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
    [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore
  )) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $texts = [Collections.Generic.List[object]]::new()
  foreach ($language in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    if ($null -eq $engine) { throw 'OCR language unavailable' }
    $recognized = Get-WinRtResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $lines = [Collections.Generic.List[string]]::new()
    foreach ($line in $recognized.Lines) { $lines.Add($line.Text) }
    $texts.Add($lines.ToArray())
  }
  if ($texts.Count -eq 0) { throw 'OCR unavailable' }

  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::Out.Write((ConvertTo-Json -Compress -InputObject $texts.ToArray()))
} catch {
  exit 1
} finally {
  if ($null -ne $bitmap) { $bitmap.Dispose() }
  if ($null -ne $stream) { $stream.Dispose() }
  if ($null -ne $source) { $source.Dispose() }
}
`;

// A recognizable credential label at the end of a reading, with no value
// visible to OCR, cannot establish that the area is clear.
const unreadableCredential = /(?:^|\s)(?:(?:proxy[ _-]?)?authorization[ \t]*:[ \t]*(?:(?:bearer|basic|token)[ \t]*)?|(?:api[ _-]?key|(?:client[ _-]?)?secret|password|passphrase|(?:access[ _-]?)?token|scope[ _-]?ref|密码|口令|密钥|令牌|凭据)[ \t]*[:=])[ \t]*$/iu;

export function reviewRecognizedImage(output, manualReview) {
  let languages;
  try {
    languages = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
  } catch {
    throw failure('ATTACHMENT_REVIEW_UNAVAILABLE');
  }
  if (!Array.isArray(languages) || !languages.length || !languages.every(lines =>
    Array.isArray(lines) && lines.every(line => typeof line === 'string'))) {
    throw failure('ATTACHMENT_REVIEW_UNAVAILABLE');
  }
  assertNoCredentials(languages);
  if (languages.some(lines => unreadableCredential.test(lines.join('\n').normalize('NFKC').trim()))) {
    throw failure('ATTACHMENT_REVIEW_UNAVAILABLE');
  }
  if (manualReview !== true && (manualReview !== undefined || languages.some(lines => lines.some(line => line.trim())))) {
    throw failure('ATTACHMENT_REVIEW_REQUIRED');
  }
}
