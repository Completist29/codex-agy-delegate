import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { crc32 } from 'node:zlib';
import { failure } from './policy.mjs';
import { recognizeImage, reviewRecognizedImage } from './image-review.mjs';

const imageLimit = 5 * 1024 * 1024;
const roundLimit = 10 * 1024 * 1024;
const maxSide = 8192;
const maxPixels = 16_777_216;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Lock each ancestor against replacement, inspect native reparse attributes and
// read through the same handle whose type, link count and length were checked.
const reader = String.raw`
$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
  $request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class AttachmentReader {
    const uint ReadData = 0x0001, ReadAttributes = 0x0080, ReadAccess = 0x80000000;
    const uint Directory = 0x10, ReparsePoint = 0x400;
    const uint ReadShare = 1, WriteShare = 2, OpenExisting = 3;
    const uint OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
    const uint FixedDrive = 3, FileTypeDisk = 1;

    [StructLayout(LayoutKind.Sequential)]
    struct FileInformation {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        public long Size { get { return ((long) SizeHigh << 32) | SizeLow; } }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetDriveType(string root);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share,
        IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path,
        uint capacity, uint flags);
    [DllImport("kernel32.dll")]
    static extern uint GetFileType(SafeFileHandle handle);

    static FileInformation CheckHandle(SafeFileHandle handle, string expected, bool directory) {
        FileInformation info;
        if (handle.IsInvalid || GetFileType(handle) != FileTypeDisk ||
            !GetFileInformationByHandle(handle, out info) ||
            (info.Attributes & ReparsePoint) != 0 ||
            ((info.Attributes & Directory) != 0) != directory ||
            (!directory && info.Links != 1)) {
            throw new IOException("ATTACHMENT_FILE_DENIED");
        }
        var name = new StringBuilder(expected.Length + 9);
        uint length = GetFinalPathNameByHandle(handle, name, (uint) name.Capacity, 0);
        if (length == 0 || length >= name.Capacity ||
            !string.Equals(name.ToString(), @"\\?\" + expected, StringComparison.OrdinalIgnoreCase)) {
            throw new IOException("ATTACHMENT_FILE_DENIED");
        }
        return info;
    }

    public static byte[] Read(string path, int limit) {
        string root = Path.GetPathRoot(path);
        if (GetDriveType(root) != FixedDrive) throw new IOException("ATTACHMENT_FILE_DENIED");
        string[] components = path.Substring(root.Length).Split(Path.DirectorySeparatorChar);
        var ancestors = new List<SafeFileHandle>();
        string current = root;
        try {
            for (int index = 0; index < components.Length; index++) {
                var ancestor = CreateFile(current, ReadAttributes, ReadShare | WriteShare,
                    IntPtr.Zero, OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
                ancestors.Add(ancestor);
                CheckHandle(ancestor, current, true);
                current = Path.Combine(current, components[index]);
            }

            using (var file = CreateFile(current, ReadAccess | ReadData | ReadAttributes, ReadShare,
                IntPtr.Zero, OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero)) {
                FileInformation before = CheckHandle(file, current, false);
                if (before.Size > limit) throw new IOException("ATTACHMENT_TOO_LARGE");
                if (before.Size < 1) throw new IOException("ATTACHMENT_INVALID_IMAGE");
                byte[] bytes = new byte[(int) before.Size];
                using (var stream = new FileStream(file, FileAccess.Read)) {
                    for (int offset = 0; offset < bytes.Length;) {
                        int count = stream.Read(bytes, offset, bytes.Length - offset);
                        if (count == 0) throw new IOException("ATTACHMENT_FILE_CHANGED");
                        offset += count;
                    }
                    if (stream.ReadByte() != -1 || CheckHandle(file, current, false).Size != before.Size) {
                        throw new IOException("ATTACHMENT_FILE_CHANGED");
                    }
                }
                return bytes;
            }
        } finally {
            for (int index = ancestors.Count - 1; index >= 0; index--) ancestors[index].Dispose();
        }
    }
}
'@
  $bytes = [AttachmentReader]::Read($request.path, $request.limit)
  [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
} catch {
  $code = $_.Exception.GetBaseException().Message
  if ($code -notin @('ATTACHMENT_FILE_DENIED','ATTACHMENT_TOO_LARGE','ATTACHMENT_INVALID_IMAGE','ATTACHMENT_FILE_CHANGED')) {
    $code = 'ATTACHMENT_READ_FAILED'
  }
  [Console]::Error.WriteLine($code)
  exit 1
}
`;

// Only the validated image stream reaches the decoder. Draw onto a fresh bitmap
// so EXIF, profiles and hidden RGB under transparent pixels never enter the output.
const decoder = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Drawing
  $source = [IO.MemoryStream]::new()
  [Console]::OpenStandardInput().CopyTo($source)
  $source.Position = 0
  $image = [Drawing.Image]::FromStream($source, $false, $true)
  if ($image.Width -ne [int]$env:AGY_IMAGE_WIDTH -or $image.Height -ne [int]$env:AGY_IMAGE_HEIGHT) {
    throw 'ATTACHMENT_INVALID_IMAGE'
  }
  $output = [IO.MemoryStream]::new()
  $bitmap = [Drawing.Bitmap]::new($image.Width, $image.Height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $graphics.Clear([Drawing.Color]::White)
  $graphics.DrawImageUnscaled($image, 0, 0)
  $graphics.Dispose()
  if ($env:AGY_IMAGE_TYPE -eq 'image/jpeg') {
    $jpeg = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg'
    $settings = [Drawing.Imaging.EncoderParameters]::new(1)
    $settings.Param[0] = [Drawing.Imaging.EncoderParameter]::new([Drawing.Imaging.Encoder]::Quality, [long]95)
    $bitmap.Save($output, $jpeg, $settings)
    $settings.Dispose()
  } else {
    $bitmap.Save($output, [Drawing.Imaging.ImageFormat]::Png)
  }
  $bitmap.Dispose()
  $image.Dispose()
  $source.Dispose()
  if ($output.Length -gt [int]$env:AGY_IMAGE_LIMIT) { throw 'ATTACHMENT_TOO_LARGE' }
  $output.WriteTo([Console]::OpenStandardOutput())
  $output.Dispose()
} catch {
  $code = $_.Exception.Message
  if ($code -ne 'ATTACHMENT_TOO_LARGE') { $code = 'ATTACHMENT_INVALID_IMAGE' }
  [Console]::Error.WriteLine($code)
  exit 1
}
`;

function windowsPath(file) {
  if (typeof file !== 'string' || file.length > 259) throw failure('ATTACHMENT_FILE_DENIED');
  const path = file.replaceAll('/', '\\');
  if (!/^[a-z]:\\[^\\]/i.test(path)) throw failure('ATTACHMENT_FILE_DENIED');
  for (const component of path.slice(3).split('\\')) {
    if (!component || /[<>:"|?*\x00-\x1f]|[. ]$/.test(component) ||
        /^(aux|clock\$|con|conin\$|conout\$|nul|prn|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i.test(component)) {
      throw failure('ATTACHMENT_FILE_DENIED');
    }
  }
  return path;
}

function runPowerShell(script, input, maxBytes, environment = {}, signal) {
  signal?.throwIfAborted();
  if (process.platform !== 'win32') throw failure('ATTACHMENT_PLATFORM_UNAVAILABLE');
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\[^\\]/i.test(root)) throw failure('ATTACHMENT_PLATFORM_UNAVAILABLE');
  const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')];
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: root, WINDIR: root, TEMP: process.env.TEMP, TMP: process.env.TMP, ...environment },
    });
    let length = 0;
    let diagnostic = '';
    let abortCode;
    const chunks = [];
    const abort = code => {
      abortCode ??= code;
      child.kill();
    };
    const cancel = () => abort('ATTACHMENT_CANCELLED');
    signal?.addEventListener('abort',cancel,{once:true});
    const timer = setTimeout(() => abort('ATTACHMENT_PROCESS_TIMEOUT'), 15_000);
    child.stdout.on('data', chunk => {
      if (abortCode) return;
      length += chunk.length;
      if (length > maxBytes) abort('ATTACHMENT_TOO_LARGE');
      else chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      diagnostic = (diagnostic + chunk.toString('utf8')).slice(-512);
    });
    child.stdin.on('error', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      reject(failure('ATTACHMENT_PROCESS_UNAVAILABLE'));
    });
    child.on('close', code => {
      signal?.removeEventListener('abort',cancel);
      clearTimeout(timer);
      if (abortCode) reject(failure(abortCode));
      else if (code === 0) resolve(Buffer.concat(chunks, length));
      else {
        const detail = diagnostic.match(/^ATTACHMENT_(?:FILE_DENIED|TOO_LARGE|INVALID_IMAGE|FILE_CHANGED|READ_FAILED)$/m);
        reject(failure(detail?.[0] ?? 'ATTACHMENT_PROCESS_FAILED'));
      }
    });
    child.stdin.end(input);
  });
}

function invalidImage() {
  return failure('ATTACHMENT_INVALID_IMAGE');
}

function checkedDimensions(width, height) {
  if (!width || !height) throw invalidImage();
  if (width > maxSide || height > maxSide || width * height > maxPixels) {
    throw failure('ATTACHMENT_DIMENSIONS_EXCEEDED');
  }
  return { width, height };
}

function verifiedChunk(bytes, start, end) {
  if (crc32(bytes.subarray(start + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw invalidImage();
  return bytes.subarray(start, end);
}

function png(bytes) {
  const parts = [pngSignature];
  let dimensions;
  let hasImageData = false;
  for (let start = pngSignature.length; start + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(start);
    const end = start + 12 + length;
    if (end > bytes.length) throw invalidImage();
    const type = bytes.toString('latin1', start + 4, start + 8);
    if (!/^[a-zA-Z]{4}$/.test(type)) throw invalidImage();
    if (!dimensions) {
      if (type !== 'IHDR' || length !== 13) throw invalidImage();
      dimensions = checkedDimensions(bytes.readUInt32BE(start + 8), bytes.readUInt32BE(start + 12));
    } else if (type === 'IHDR' || type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      throw invalidImage();
    }
    if (type === 'PLTE' && (hasImageData || !length || length > 768 || length % 3)) throw invalidImage();
    if (type === 'tRNS' && (hasImageData || !length || length > 256)) throw invalidImage();
    if (type === 'IDAT') hasImageData = true;
    if (type === 'IEND') {
      if (length !== 0 || !hasImageData) throw invalidImage();
      parts.push(verifiedChunk(bytes, start, end));
      return { ...dimensions, mimeType: 'image/png', clean: Buffer.concat(parts) };
    }
    if (type === 'IHDR' || type === 'PLTE' || type === 'IDAT' || type === 'tRNS') {
      parts.push(verifiedChunk(bytes, start, end));
    } else if (type[0] === type[0].toUpperCase()) {
      throw invalidImage();
    }
    start = end;
  }
  throw invalidImage();
}

function endOfScan(bytes, offset) {
  while (offset < bytes.length) {
    const start = bytes.indexOf(0xff, offset);
    if (start < 0) break;
    offset = start + 1;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker !== 0 && !(marker >= 0xd0 && marker <= 0xd7)) return start;
  }
  throw invalidImage();
}

function jpeg(bytes) {
  const parts = [bytes.subarray(0, 2)];
  let dimensions;
  let hasScan = false;
  for (let start = 2; start + 1 < bytes.length;) {
    if (bytes[start] !== 0xff) throw invalidImage();
    let offset = start + 1;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      if (!dimensions || !hasScan) throw invalidImage();
      parts.push(bytes.subarray(start, offset));
      return { ...dimensions, mimeType: 'image/jpeg', clean: Buffer.concat(parts) };
    }
    if (offset + 2 > bytes.length) throw invalidImage();
    const length = bytes.readUInt16BE(offset);
    let end = offset + length;
    if (length < 2 || end > bytes.length) throw invalidImage();
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (dimensions || length < 8) throw invalidImage();
      const components = bytes[offset + 7];
      if ((components !== 1 && components !== 3) || length !== 8 + 3 * components) throw invalidImage();
      dimensions = checkedDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    } else if (marker === 0xda) {
      if (!dimensions) throw invalidImage();
      hasScan = true;
      end = endOfScan(bytes, end);
    } else if (marker !== 0xc4 && marker !== 0xdb && marker !== 0xdd) {
      if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) throw invalidImage();
      start = end;
      continue;
    }
    parts.push(bytes.subarray(start, end));
    start = end;
  }
  throw invalidImage();
}

function checkedImage(bytes) {
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) return png(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  throw invalidImage();
}

export async function hashApprovedImage(file) {
  const path = windowsPath(file);
  const bytes = await runPowerShell(reader, JSON.stringify({ path, limit: imageLimit }), imageLimit);
  const { mimeType } = checkedImage(bytes);
  const extension = win32.extname(path).toLowerCase();
  if ((mimeType === 'image/png' && extension !== '.png') ||
      (mimeType === 'image/jpeg' && !['.jpg', '.jpeg'].includes(extension))) {
    throw failure('ATTACHMENT_INVALID_IMAGE');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

export async function loadImages(refs, resolveAttachment, signal) {
  const result = { blocks: [], bytes: 0, inputBytes: 0, receipts: [] };
  if (!Array.isArray(refs) || new Set(refs).size !== refs.length) throw failure('ATTACHMENT_INVALID_REFS');
  if (refs.length === 0) return result;
  if (typeof resolveAttachment !== 'function') throw failure('ATTACHMENT_RESOLVER_UNAVAILABLE');
  for (const id of refs) {
    if (typeof id !== 'string' || !id) throw failure('ATTACHMENT_INVALID_REFS');
    let attachment;
    try {
      attachment = await resolveAttachment(id);
    } catch {
      throw failure('ATTACHMENT_RESOLVE_FAILED');
    }
    const expected = attachment?.sha256;
    if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) throw failure('ATTACHMENT_INVALID_HASH');
    const path = windowsPath(attachment.path);
    const inputLimit = Math.min(imageLimit, roundLimit - result.inputBytes);
    const outputLimit = Math.min(imageLimit, roundLimit - result.bytes);
    if (!inputLimit || !outputLimit) throw failure('ATTACHMENT_TOO_LARGE');
    const bytes = await runPowerShell(reader, JSON.stringify({ path, limit: inputLimit }), inputLimit, {}, signal);
    result.inputBytes += bytes.length;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== expected) throw failure('ATTACHMENT_HASH_MISMATCH');

    const { width, height, mimeType, clean } = checkedImage(bytes);
    const decoded = await runPowerShell(decoder, clean, outputLimit, {
      AGY_IMAGE_WIDTH: String(width), AGY_IMAGE_HEIGHT: String(height),
      AGY_IMAGE_TYPE: mimeType, AGY_IMAGE_LIMIT: String(outputLimit),
    },signal);
    const sanitized = checkedImage(decoded);
    if (sanitized.width !== width || sanitized.height !== height || sanitized.mimeType !== mimeType) {
      throw invalidImage();
    }
    let recognized;
    try {
      recognized = await runPowerShell(recognizeImage, sanitized.clean, 256 * 1024, {}, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw failure('ATTACHMENT_REVIEW_UNAVAILABLE');
    }
    reviewRecognizedImage(recognized, attachment.manualReview);
    result.bytes += sanitized.clean.length;
    result.blocks.push({ type: 'image', data: sanitized.clean.toString('base64'), mimeType });
    result.receipts.push({ id, sha256, width, height });
  }
  return result;
}
