import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';

interface ScannerSetupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRetryConnect: () => void;
}

interface QrItem {
  id: string;
  title: string;
  subtitle: string;
  value: string;
}

const MAIN_CODES: QrItem[] = [
  {
    id: 'vcom',
    title: '1. Перевести в COM-порт',
    subtitle: 'USB virtual COM',
    value: '%0901D02%',
  },
  {
    id: 'suffix',
    title: '2а. Настройка суффикса',
    subtitle: 'Suffix string setting',
    value: '%8002M%',
  },
  {
    id: 'end',
    title: '2б. Очистить и сохранить',
    subtitle: 'Отсканируйте сразу после 2а',
    value: '%END%',
  },
];

const HID_FALLBACK_CODE: QrItem = {
  id: 'hid',
  title: 'Вернуть режим клавиатуры',
  subtitle: 'HID keyboard',
  value: '%0901D00%',
};

const ScannerSetupModal: React.FC<ScannerSetupModalProps> = ({ isOpen, onClose, onRetryConnect }) => {
  const [qrUrls, setQrUrls] = useState<Record<string, string>>({});
  const [showHidRestore, setShowHidRestore] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    const generateAll = async () => {
      const items = [...MAIN_CODES, HID_FALLBACK_CODE];
      const entries = await Promise.all(
        items.map(async (item) => {
          const url = await QRCode.toDataURL(item.value, {
            width: 180,
            margin: 2,
            errorCorrectionLevel: 'M',
            color: { dark: '#000000', light: '#ffffff' },
          });
          return [item.id, url] as const;
        })
      );
      if (!cancelled) {
        setQrUrls(Object.fromEntries(entries));
      }
    };

    void generateAll();
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 animate-fadeIn"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl border border-gray-200 max-w-3xl w-full overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-gray-50">
          <div>
            <h3 className="font-bold text-gray-800 text-lg">Настройка сканера Mindeo в COM-порт</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Отсканируйте QR-коды прямо с экрана по порядку слева направо
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 text-xl leading-none px-2 py-1"
            aria-label="Закрыть"
          >
            ✕
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-xs text-blue-800">
            COM-порт не найден или не выбран. Если сканер сейчас работает как клавиатура, отсканируйте код <b>1</b> для перехода в <b>USB virtual COM</b>, а затем по очереди <b>2а → 2б</b>, чтобы убрать суффикс. После этого нажмите <b>«Подключить COM-порт»</b>.
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {MAIN_CODES.map((item) => (
              <div
                key={item.id}
                className="border border-gray-200 rounded-xl p-4 flex flex-col items-center text-center bg-white shadow-sm"
              >
                <div className="text-sm font-bold text-gray-800">{item.title}</div>
                <div className="text-[11px] text-gray-500 mb-3">{item.subtitle}</div>
                {qrUrls[item.id] ? (
                  <img
                    src={qrUrls[item.id]}
                    alt={item.value}
                    className="w-40 h-40 border border-gray-100 rounded-lg bg-white"
                  />
                ) : (
                  <div className="w-40 h-40 bg-gray-100 rounded-lg animate-pulse" />
                )}
                <code className="mt-2 text-xs font-mono bg-gray-100 text-gray-700 px-2 py-0.5 rounded">
                  {item.value}
                </code>
              </div>
            ))}
          </div>

          <div className="border-t border-gray-100 pt-3">
            <button
              type="button"
              onClick={() => setShowHidRestore((v) => !v)}
              className="text-xs text-gray-500 hover:text-gray-700 underline"
            >
              {showHidRestore ? 'Скрыть возврат в HID' : 'Как вернуть обратно в режим клавиатуры (HID)?'}
            </button>
            {showHidRestore && (
              <div className="mt-3 flex items-center gap-4 p-3 rounded-xl border border-gray-200 bg-gray-50">
                {qrUrls[HID_FALLBACK_CODE.id] && (
                  <img
                    src={qrUrls[HID_FALLBACK_CODE.id]}
                    alt={HID_FALLBACK_CODE.value}
                    className="w-24 h-24 rounded-lg bg-white border border-gray-200"
                  />
                )}
                <div className="text-xs text-gray-600 space-y-1">
                  <div className="font-bold text-gray-800">{HID_FALLBACK_CODE.title}</div>
                  <div>Отсканируйте этот QR-код, чтобы вернуть сканер в обычный режим клавиатуры (HID).</div>
                  <code className="inline-block font-mono bg-white border border-gray-200 px-2 py-0.5 rounded">
                    {HID_FALLBACK_CODE.value}
                  </code>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="px-6 py-4 bg-gray-50 border-t border-gray-100 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-100"
          >
            Закрыть
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onRetryConnect();
            }}
            className="px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold shadow-sm"
          >
            🔌 Подключить COM-порт
          </button>
        </div>
      </div>
    </div>
  );
};

export default ScannerSetupModal;
