import type React from 'react';
import { useEffect, useRef, useState, useCallback } from 'react';

const ALLOWED_CTRL_KEYS = new Set(['c', 'v', 'x', 'a', 'z', 'y', 'с', 'м', 'ч', 'ф', 'я', 'н']);
export const GS_CHAR = '\u001D';

interface SerialPortLike {
  open: (options: { baudRate: number }) => Promise<void>;
  close: () => Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
}

interface NavigatorSerialLike {
  requestPort: () => Promise<SerialPortLike>;
}

/**
 * Checks if a KeyboardEvent corresponds to GS emitted as Ctrl+] (including Russian layout Ctrl+ъ).
 */
function isGsCtrlCombo(e: KeyboardEvent | React.KeyboardEvent): boolean {
  return (
    e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.key === ']' || e.key === 'ъ' || e.key === 'Ъ' || e.code === 'BracketRight')
  );
}

/**
 * Checks whether a KeyboardEvent is a scanner-triggered control/hotkey combination
 * that should be blocked while scanning into a barcode input.
 */
export function isBlockedScannerShortcut(e: KeyboardEvent | React.KeyboardEvent): boolean {
  if (e.key === 'F12') return true;

  if (e.ctrlKey && !e.metaKey) {
    const k = e.key.toLowerCase();
    if (!ALLOWED_CTRL_KEYS.has(k) && k !== 'control') {
      return true;
    }
  }

  if (e.altKey && !e.metaKey) {
    const k = e.key.toLowerCase();
    if (k !== 'alt' && k !== 'shift') {
      return true;
    }
  }

  return false;
}

/**
 * Normalizes a scanned/pasted barcode while PRESERVING GS (\x1D / \u001D).
 * Removes only line breaks, null bytes, and symbology prefixes (]d2, ]C1).
 */
export function normalizeScannedCode(raw: string): string {
  return raw
    .replace(/^\]d2|^\]C1/i, '')
    .replace(/[\r\n\t\0]/g, '')
    .trim();
}

/**
 * Input onKeyDown handler:
 * - Enter triggers onEnter
 * - Ctrl+] (HID GS representation) inserts real \u001D into the input value
 * - Other scanner Ctrl/Alt/F12 shortcuts are prevented from firing browser actions
 */
export function handleScannerKeyDown(
  e: React.KeyboardEvent<HTMLInputElement>,
  onEnter?: () => void,
  onValueChange?: (nextValue: string) => void
): void {
  if (e.key === 'Enter') {
    e.preventDefault();
    onEnter?.();
    return;
  }

  if (isGsCtrlCombo(e)) {
    e.preventDefault();
    e.stopPropagation();
    const input = e.currentTarget;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const nextVal = input.value.slice(0, start) + GS_CHAR + input.value.slice(end);
    onValueChange?.(nextVal);
    requestAnimationFrame(() => {
      try {
        input.setSelectionRange(start + 1, start + 1);
      } catch {
        // ignore if input lost focus
      }
    });
    return;
  }

  if (isBlockedScannerShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/**
 * Window-level capture guard active while a barcode input is focused.
 */
export function useScannerHotkeysGuard(isFocused: boolean): void {
  useEffect(() => {
    if (!isFocused) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (isBlockedScannerShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isFocused]);
}

/**
 * Web Serial API hook for reading barcode scanners configured in Virtual COM / Bluetooth SPP mode.
 * Preserves GS (0x1D) byte intact without triggering any keyboard/browser shortcuts.
 */
export function useSerialScanner(onScan: (code: string) => void) {
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSetupPrompt, setNeedsSetupPrompt] = useState(false);

  const portRef = useRef<SerialPortLike | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  const isSupported = typeof navigator !== 'undefined' && 'serial' in navigator;

  const disconnect = useCallback(async () => {
    try {
      if (readerRef.current) {
        await readerRef.current.cancel();
        readerRef.current.releaseLock();
        readerRef.current = null;
      }
    } catch {
      // ignore cancel errors
    }
    try {
      if (portRef.current) {
        await portRef.current.close();
        portRef.current = null;
      }
    } catch {
      // ignore close errors
    }
    setIsConnected(false);
  }, []);

  const connect = useCallback(async () => {
    if (!isSupported) {
      setError('Web Serial API не поддерживается этим браузером (используйте Chrome или Edge)');
      return;
    }
    setError(null);
    setIsConnecting(true);

    try {
      const serial = (navigator as unknown as { serial: NavigatorSerialLike }).serial;
      const port = await serial.requestPort();
      await port.open({ baudRate: 9600 });
      portRef.current = port;
      setIsConnected(true);
      setIsConnecting(false);
      setNeedsSetupPrompt(false);

      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let flushTimer: number | null = null;

      const emitBuffer = () => {
        if (flushTimer !== null) {
          window.clearTimeout(flushTimer);
          flushTimer = null;
        }
        const cleaned = normalizeScannedCode(buffer);
        buffer = '';
        if (cleaned) {
          onScanRef.current(cleaned);
        }
      };

      const reader = port.readable?.getReader();
      if (!reader) {
        throw new Error('Порт не доступен для чтения');
      }
      readerRef.current = reader;

      // Read loop in background while port stays open
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;

            buffer += decoder.decode(value, { stream: true });

            if (buffer.includes('\r') || buffer.includes('\n')) {
              const parts = buffer.split(/[\r\n]+/);
              buffer = parts.pop() || '';
              for (const part of parts) {
                const cleaned = normalizeScannedCode(part);
                if (cleaned) onScanRef.current(cleaned);
              }
              if (flushTimer !== null) {
                window.clearTimeout(flushTimer);
                flushTimer = null;
              }
            } else {
              if (flushTimer !== null) window.clearTimeout(flushTimer);
              flushTimer = window.setTimeout(emitBuffer, 90);
            }
          }
        } catch (readErr) {
          if (portRef.current) {
            setError(readErr instanceof Error ? readErr.message : 'Соединение со сканером прервано');
          }
        } finally {
          if (flushTimer !== null) window.clearTimeout(flushTimer);
          try { reader.releaseLock(); } catch { /* ignore */ }
          readerRef.current = null;
          setIsConnected(false);
        }
      })();
    } catch (err) {
      setIsConnecting(false);
      // User cancelled port picker or no COM devices were available -> offer scanner setup QR modal
      if (err instanceof DOMException && err.name === 'NotFoundError') {
        setNeedsSetupPrompt(true);
        return;
      }
      setError(err instanceof Error ? err.message : 'Не удалось подключить COM-порт');
      await disconnect();
    }
  }, [isSupported, disconnect]);

  useEffect(() => {
    return () => {
      void disconnect();
    };
  }, [disconnect]);

  const dismissSetupPrompt = useCallback(() => setNeedsSetupPrompt(false), []);

  return {
    isSupported,
    isConnected,
    isConnecting,
    error,
    needsSetupPrompt,
    dismissSetupPrompt,
    connect,
    disconnect,
  };
}
