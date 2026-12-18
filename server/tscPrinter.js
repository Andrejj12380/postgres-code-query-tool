import net from 'net';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Converts mm to printer dots using printer DPI (203 or 300).
 */
export function mmToDots(mm, dpi = 300) {
  const dotsPerMm = dpi === 203 ? 8 : 11.811;
  return Math.max(0, Math.round(Number(mm || 0) * dotsPerMm));
}

/**
 * Formats a DataMatrix payload for TSPL2 DMATRIX command.
 * Replaces ASCII GS (0x1D) with ~d029 and optionally prepends ~1 (FNC1 for GS1).
 */
export function formatTsplDataMatrixContent(rawCode, gs1Mode = true) {
  let s = String(rawCode || '')
    .replace(/~/g, '~~')
    .replace(/"/g, '\\["]')
    .replace(/\u001D/g, '~d029');
  if (gs1Mode && !s.startsWith('~1')) {
    s = `~1${s}`;
  }
  return s;
}

/**
 * Builds a complete TSPL2 command buffer for a single label.
 * `bitmaps` is an array of pre-rendered 1-bit monochrome text elements from the client:
 *   { xDots, yDots, widthBytes, heightDots, dataBase64 }
 */
export function buildTsplLabelBuffer({ template, code, bitmaps = [] }) {
  const dpi = template.dpi === 203 ? 203 : 300;
  const widthMm = Number(template.widthMm) || 58;
  const heightMm = Number(template.heightMm) || 40;
  const gapMm = Number(template.gapMm ?? 2);
  const direction = template.direction === 0 ? 0 : 1;
  const density = Math.min(15, Math.max(0, Number(template.density ?? 10)));
  const speed = Math.min(14, Math.max(1, Number(template.speed ?? 4)));

  const chunks = [];
  const header = [
    `SIZE ${widthMm} mm, ${heightMm} mm`,
    `GAP ${gapMm} mm, 0 mm`,
    `DIRECTION ${direction}`,
    `DENSITY ${density}`,
    `SPEED ${speed}`,
    `CLS`,
    ''
  ].join('\r\n');
  chunks.push(Buffer.from(header, 'ascii'));

  // Static / Cyrillic elements rendered to 1-bit monochrome BITMAP
  for (const bmp of bitmaps) {
    if (!bmp || !bmp.dataBase64 || !bmp.widthBytes || !bmp.heightDots) continue;
    const rawBytes = Buffer.from(bmp.dataBase64, 'base64');
    const cmdPrefix = Buffer.from(
      `BITMAP ${Math.round(bmp.xDots)},${Math.round(bmp.yDots)},${Math.round(bmp.widthBytes)},${Math.round(bmp.heightDots)},0,`,
      'ascii'
    );
    chunks.push(cmdPrefix, rawBytes, Buffer.from('\r\n', 'ascii'));
  }

  // Native TSPL2 DataMatrix + optional ASCII codeText
  const offX = Number(template.offsetXMm || 0);
  const offY = Number(template.offsetYMm || 0);
  const elements = Array.isArray(template.elements) ? template.elements : [];
  for (const el of elements) {
    if (!el || !el.visible) continue;
    if (el.type === 'datamatrix') {
      const x = mmToDots(el.xMm + offX, dpi);
      const y = mmToDots(el.yMm + offY, dpi);
      const w = Math.max(40, mmToDots(el.widthMm || 20, dpi));
      const h = Math.max(40, mmToDots(el.heightMm || 20, dpi));
      const modDots = Math.min(16, Math.max(2, Number(el.moduleSizeDots || (dpi === 300 ? 6 : 4))));
      const dmContent = formatTsplDataMatrixContent(code, el.gs1Mode !== false);
      chunks.push(Buffer.from(`DMATRIX ${x},${y},${w},${h},x${modDots},"${dmContent}"\r\n`, 'ascii'));
    } else if (el.type === 'codeText') {
      // Printable human-readable code tail (last N characters, ASCII-safe)
      const x = mmToDots(el.xMm + offX, dpi);
      const y = mmToDots(el.yMm + offY, dpi);
      const cleanAscii = String(code || '').replace(/[\u0000-\u001F\u007F]/g, '');
      const tailLen = Number(el.tailLength ?? 10);
      const tail = tailLen > 0 ? cleanAscii.slice(-tailLen) : cleanAscii;
      const escaped = tail.replace(/"/g, '\\["]');
      const pt = Number(el.fontSizePt || 8);
      const fontId = pt <= 6 ? '1' : '2';
      const mul = pt >= 12 ? 2 : 1;
      chunks.push(Buffer.from(`TEXT ${x},${y},"${fontId}",0,${mul},${mul},"${escaped}"\r\n`, 'ascii'));
    }
  }

  chunks.push(Buffer.from('PRINT 1,1\r\n', 'ascii'));
  return Buffer.concat(chunks);
}

/**
 * Formats a DataMatrix payload for ZPL II ^BX / ^FH\^FD command.
 * Escapes GS (0x1D) as \1D and prepends _1 (FNC1) when gs1Mode is enabled.
 */
export function formatZplDataMatrixContent(rawCode, gs1Mode = true) {
  let s = String(rawCode || '')
    .replace(/\\/g, '\\5C')
    .replace(/\^/g, '\\5E')
    .replace(/~/g, '\\7E')
    .replace(/_/g, '\\5F')
    .replace(/\u001D/g, '\\1D');
  if (gs1Mode) {
    s = `_1${s}`;
  }
  return s;
}

/**
 * Builds a complete ZPL II command buffer for a single label.
 * Static/Cyrillic text bitmaps are converted to ASCII hex ^GFA blocks (1 = black, 0 = white).
 */
export function buildZplLabelBuffer({ template, code, bitmaps = [] }) {
  const dpi = template.dpi === 203 ? 203 : 300;
  const widthDots = Math.max(80, mmToDots(template.widthMm || 58, dpi));
  const heightDots = Math.max(80, mmToDots(template.heightMm || 40, dpi));
  const density = Math.min(30, Math.max(0, Math.round(Number(template.density ?? 10) * 2)));
  const speed = Math.min(14, Math.max(1, Number(template.speed ?? 4)));

  const lines = [
    '^XA',
    '^LH0,0',
    `^PW${widthDots}`,
    `^LL${heightDots}`,
    `~SD${density}`,
    `^PR${speed}`,
    '^CI28'
  ];

  // Static / Cyrillic elements via ^GFA (inverted from TSPL 0=black to ZPL 1=black)
  for (const bmp of bitmaps) {
    if (!bmp || !bmp.dataBase64 || !bmp.widthBytes || !bmp.heightDots) continue;
    const raw = Buffer.from(bmp.dataBase64, 'base64');
    const inverted = Buffer.allocUnsafe(raw.length);
    for (let i = 0; i < raw.length; i++) {
      inverted[i] = raw[i] ^ 0xff;
    }
    const totalBytes = inverted.length;
    const hex = inverted.toString('hex').toUpperCase();
    lines.push(
      `^FO${Math.round(bmp.xDots)},${Math.round(bmp.yDots)}^GFA,${totalBytes},${totalBytes},${Math.round(bmp.widthBytes)},${hex}^FS`
    );
  }

  const offX = Number(template.offsetXMm || 0);
  const offY = Number(template.offsetYMm || 0);
  const elements = Array.isArray(template.elements) ? template.elements : [];
  for (const el of elements) {
    if (!el || !el.visible) continue;
    if (el.type === 'datamatrix') {
      const x = mmToDots(el.xMm + offX, dpi);
      const y = mmToDots(el.yMm + offY, dpi);
      const modDots = Math.min(16, Math.max(2, Number(el.moduleSizeDots || (dpi === 300 ? 6 : 4))));
      const gs1 = el.gs1Mode !== false;
      const dmContent = formatZplDataMatrixContent(code, gs1);
      if (gs1) {
        lines.push(`^FO${x},${y}^BXN,${modDots},200,,,,_^FH\\^FD${dmContent}^FS`);
      } else {
        lines.push(`^FO${x},${y}^BXN,${modDots},200^FH\\^FD${dmContent}^FS`);
      }
    } else if (el.type === 'codeText') {
      const x = mmToDots(el.xMm + offX, dpi);
      const y = mmToDots(el.yMm + offY, dpi);
      const cleanAscii = String(code || '').replace(/[\u0000-\u001F\u007F]/g, '');
      const tailLen = Number(el.tailLength ?? 10);
      const tail = tailLen > 0 ? cleanAscii.slice(-tailLen) : cleanAscii;
      const safeTail = tail.replace(/\^/g, ' ').replace(/~/g, ' ');
      const fontDots = Math.max(16, Math.round(((el.fontSizePt || 8) * dpi) / 72));
      lines.push(`^FO${x},${y}^A0N,${fontDots},${fontDots}^FD${safeTail}^FS`);
    }
  }

  lines.push('^PQ1^XZ', '');
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

export function buildLabelBuffer({ printer, template, code, bitmaps = [] }) {
  if (printer && printer.language === 'zpl') {
    return buildZplLabelBuffer({ template, code, bitmaps });
  }
  return buildTsplLabelBuffer({ template, code, bitmaps });
}

/**
 * Decodes TSC 1-byte status returned by <ESC>!? (0x1B 0x21 0x3F).
 */
export function decodeTscStatusByte(byte) {
  if (byte === 0) return { ok: true, message: 'Готов к печати' };
  const reasons = [];
  if (byte & 0x01) reasons.push('открыта крышка (Head open)');
  if (byte & 0x02) reasons.push('замятие бумаги (Paper jam)');
  if (byte & 0x04) reasons.push('закончилась бумага (Out of paper)');
  if (byte & 0x08) reasons.push('закончился риббон (Out of ribbon)');
  if (byte & 0x10) reasons.push('принтер на паузе (Pause)');
  if (byte & 0x20) reasons.push('печать в процессе (Printing)');
  if (byte & 0x80) reasons.push('ошибка оборудования');
  // 0x20 (Printing) alone is normal during active print; others are blocking errors
  const blocking = (byte & ~0x20) !== 0;
  return {
    ok: !blocking,
    message: reasons.length > 0 ? reasons.join(', ') : `Статус 0x${byte.toString(16)}`
  };
}

/**
 * Queries network printer status over TCP port 9100 (<ESC>!? for TSPL, ~HS for ZPL).
 */
export function queryTscNetworkStatus(host, port = 9100, timeoutMs = 2000, language = 'tspl') {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    socket.setTimeout(timeoutMs);
    socket.on('error', (err) => done(err));
    socket.on('timeout', () => done(new Error(`Таймаут подключения к принтеру ${host}:${port}`)));
    socket.on('data', (data) => {
      if (data && data.length > 0) {
        if (language === 'zpl') {
          done(null, { ok: true, message: 'Принтер ZPL на связи' });
        } else {
          done(null, decodeTscStatusByte(data[0]));
        }
      }
    });

    socket.connect(Number(port) || 9100, host, () => {
      if (language === 'zpl') {
        socket.write(Buffer.from('~HS\r\n', 'ascii'));
      } else {
        socket.write(Buffer.from([0x1b, 0x21, 0x3f])); // ESC ! ?
      }
      setTimeout(() => done(null, { ok: true, message: 'Подключено (TCP)' }), 450);
    });
  });
}

/**
 * Sends a raw TSPL Buffer over TCP/IP (port 9100) to a network TSC printer.
 */
export function sendToNetworkTsc(host, port = 9100, buffer, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve();
    };

    socket.setTimeout(timeoutMs);
    socket.on('error', (err) => done(err));
    socket.on('timeout', () => done(new Error(`Таймаут отправки на принтер ${host}:${port}`)));

  socket.connect(Number(port) || 9100, host, () => {
    socket.write(buffer, (writeErr) => {
      if (writeErr) return done(writeErr);
      socket.end(() => done(null));
    });
  });
});
}

/**
 * Parses Zebra/ZPL ~HS response lines to detect printer errors and buffer count.
 */
export function decodeZplHsStatus(rawText) {
  const cleaned = String(rawText || '').replace(/[\x02\x03]/g, '').trim();
  const lines = cleaned.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return { ok: true, formatsInBuffer: 0, message: 'Подключено' };

  const p1 = lines[0].split(',');
  const p2 = lines[1] ? lines[1].split(',') : [];
  const paperOut = p1[1] === '1';
  const paused = p1[2] === '1';
  const formatsInBuffer = Number(p1[3] || 0);
  const headUp = p2[2] === '1';
  const ribbonOut = p2[3] === '1';

  const reasons = [];
  if (headUp) reasons.push('открыта крышка (Head Up)');
  if (paperOut) reasons.push('закончилась бумага (Paper Out)');
  if (ribbonOut) reasons.push('закончился риббон (Ribbon Out)');
  if (paused) reasons.push('принтер на паузе (Pause)');

  return {
    ok: reasons.length === 0,
    formatsInBuffer: Number.isFinite(formatsInBuffer) ? formatsInBuffer : 0,
    message: reasons.length > 0 ? reasons.join(', ') : 'Готов к печати'
  };
}

/**
 * Recoverable printer state error (pause, head open, out of paper/ribbon, etc.).
 */
export class PrinterNotReadyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrinterNotReadyError';
  }
}

/**
 * Persistent single-socket TCP session for printing multiple labels sequentially
 * without dropping packets or exhausting the printer's TCP socket limit.
 */
export class NetworkPrinterSession {
  constructor(host, port = 9100, language = 'tspl') {
    this.host = host;
    this.port = Number(port) || 9100;
    this.language = language === 'zpl' ? 'zpl' : 'tspl';
    this.socket = null;
    this.supportsStatusReply = null;
    this._onDataQueue = [];
  }

  connect(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch {}
        reject(err);
      };

      socket.setNoDelay(true);
      socket.setTimeout(timeoutMs);
      socket.once('error', fail);
      socket.once('timeout', () => fail(new Error(`Таймаут подключения к принтеру ${this.host}:${this.port}`)));

      socket.on('data', (chunk) => {
        this.supportsStatusReply = true;
        const waiter = this._onDataQueue.shift();
        if (waiter) waiter(chunk);
      });

      socket.connect(this.port, this.host, () => {
        settled = true;
        socket.setTimeout(0);
        socket.removeListener('error', fail);
        this.socket = socket;
        resolve();
      });
    });
  }

  _writeRaw(buffer) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error('Соединение с принтером закрыто'));
      }
      const onErr = (err) => reject(err);
      this.socket.once('error', onErr);
      const ok = this.socket.write(buffer, (err) => {
        this.socket?.removeListener('error', onErr);
        if (err) reject(err);
        else resolve();
      });
      if (!ok) {
        this.socket.once('drain', () => {
          // write callback handles resolution
        });
      }
    });
  }

  _queryStatusOnce(waitMs = 350) {
    return new Promise((resolve) => {
      if (!this.socket || this.socket.destroyed) return resolve(null);
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const idx = this._onDataQueue.indexOf(handler);
        if (idx >= 0) this._onDataQueue.splice(idx, 1);
        resolve(null);
      }, waitMs);

      const handler = (chunk) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(chunk);
      };
      this._onDataQueue.push(handler);

      const probe = this.language === 'zpl'
        ? Buffer.from('~HS\r\n', 'ascii')
        : Buffer.from([0x1b, 0x21, 0x3f]);
      this.socket.write(probe);
    });
  }

  async queryStatus() {
    const chunk = await this._queryStatusOnce(300);
    if (!chunk || chunk.length === 0) {
      if (this.supportsStatusReply === null) {
        this.supportsStatusReply = false;
      }
      return { ok: true, message: 'Подключено (TCP)' };
    }
    if (this.language === 'zpl') {
      return decodeZplHsStatus(chunk.toString('ascii'));
    }
    return decodeTscStatusByte(chunk[0]);
  }

  async checkReady() {
    const st = await this.queryStatus();
    if (!st.ok) {
      throw new PrinterNotReadyError(`Принтер не готов: ${st.message}`);
    }
    return st;
  }

  async sendLabel(buffer, labelIndex = 0) {
    await this._writeRaw(buffer);
    // Keep a clean ~150ms pace between labels in the single TCP stream:
    // fast enough for continuous feed, safe enough not to overflow printer RX buffer.
    await new Promise(r => setTimeout(r, 150));

    // Periodically check printer status (every 3rd label) to catch paper/ribbon/head-open errors
    // without forcing a start-stop pause on every label.
    if (this.supportsStatusReply !== false && labelIndex > 0 && labelIndex % 3 === 0) {
      await this.checkReady();
    }
  }

  close() {
    if (!this.socket) return Promise.resolve();
    const sock = this.socket;
    this.socket = null;
    return new Promise((resolve) => {
      if (sock.destroyed) return resolve();
      const timer = setTimeout(() => {
        try { sock.destroy(); } catch {}
        resolve();
      }, 4000);
      sock.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        sock.end();
      } catch {
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        resolve();
      }
    });
  }
}

/**
 * Lists installed Windows printers via PowerShell Get-Printer.
 */
export async function listWindowsPrinters() {
  if (process.platform !== 'win32') return [];
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'],
    { timeout: 6000, windowsHide: true }
  );
  return String(stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Sends raw TSPL bytes directly to a Windows printer spooler (USB/shared) using winspool.drv WritePrinter.
 */
export async function sendToWindowsRawPrinter(printerName, buffer) {
  if (process.platform !== 'win32') {
    throw new Error('Локальная печать через Windows Spooler доступна только на Windows');
  }

  const tmpFile = path.join(os.tmpdir(), `markview-tspl-${crypto.randomUUID()}.bin`);
  await fs.writeFile(tmpFile, buffer);

  const safePrinter = String(printerName || '').replace(/'/g, "''");
  const safePath = tmpFile.replace(/'/g, "''");

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class RawPrinterHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }

  [DllImport("winspool.Drv", EntryPoint = "OpenPrinterA", SetLastError = true, CharSet = CharSet.Ansi)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);

  [DllImport("winspool.Drv", EntryPoint = "ClosePrinter", SetLastError = true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterA", SetLastError = true, CharSet = CharSet.Ansi)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);

  [DllImport("winspool.Drv", EntryPoint = "EndDocPrinter", SetLastError = true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "StartPagePrinter", SetLastError = true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "EndPagePrinter", SetLastError = true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.Drv", EntryPoint = "WritePrinter", SetLastError = true)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);

  public static void SendBytes(string printerName, byte[] bytes) {
    IntPtr hPrinter;
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      DOCINFOA di = new DOCINFOA();
      di.pDocName = "MarkView Label";
      di.pDataType = "RAW";
      if (!StartDocPrinter(hPrinter, 1, di)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try {
        if (!StartPagePrinter(hPrinter)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try {
          IntPtr pUnmanagedBytes = Marshal.AllocCoTaskMem(bytes.Length);
          try {
            Marshal.Copy(bytes, 0, pUnmanagedBytes, bytes.Length);
            Int32 written = 0;
            if (!WritePrinter(hPrinter, pUnmanagedBytes, bytes.Length, out written)) {
              throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
          } finally {
            Marshal.FreeCoTaskMem(pUnmanagedBytes);
          }
        } finally {
          EndPagePrinter(hPrinter);
        }
      } finally {
        EndDocPrinter(hPrinter);
      }
    } finally {
      ClosePrinter(hPrinter);
    }
  }
}
"@
$bytes = [System.IO.File]::ReadAllBytes('${safePath}')
[RawPrinterHelper]::SendBytes('${safePrinter}', $bytes)
`;

  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 10000, windowsHide: true }
    );
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
  }
}
