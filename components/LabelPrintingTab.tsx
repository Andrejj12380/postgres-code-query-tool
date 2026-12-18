import React, { useEffect, useState } from 'react';
import { DbConnection, LabelTemplate, PrinterConfig, PrintJobState, Product } from '../types';
import { buildStaticBitmapsForTemplate } from '../utils/labelBitmap';

interface LabelPrintingTabProps {
  connections: DbConnection[];
  products: Product[];
  templates: LabelTemplate[];
  printers: PrinterConfig[];
  selectedDb: string;
  setSelectedDb: (id: string) => void;
  selectedProductGtin: string;
  setSelectedProductGtin: (gtin: string) => void;
  expirationDays: string;
  setExpirationDays: (days: string) => void;
  onGoToDesigner: () => void;
}

const LabelPrintingTab: React.FC<LabelPrintingTabProps> = ({
  connections,
  products,
  templates,
  printers,
  selectedDb,
  setSelectedDb,
  selectedProductGtin,
  setSelectedProductGtin,
  expirationDays,
  setExpirationDays,
  onGoToDesigner
}) => {
  const [selectedPrinterId, setSelectedPrinterId] = useState<string>(printers[0]?.id || '');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(templates[0]?.id || '');
  const [quantity, setQuantity] = useState<string>('10');
  const [productionDateStr, setProductionDateStr] = useState<string>(new Date().toISOString().slice(0, 10));
  const [job, setJob] = useState<PrintJobState | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [isTestingLabel, setIsTestingLabel] = useState(false);

  useEffect(() => {
    if (!printers.some(p => p.id === selectedPrinterId)) {
      setSelectedPrinterId(printers[0]?.id || '');
    }
  }, [printers, selectedPrinterId]);

  useEffect(() => {
    if (!templates.some(t => t.id === selectedTemplateId)) {
      setSelectedTemplateId(templates[0]?.id || '');
    }
  }, [templates, selectedTemplateId]);

  useEffect(() => {
    if (!job || (job.status !== 'running' && job.status !== 'paused')) return;
    const timer = window.setInterval(async () => {
      try {
        const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
        const resp = await fetch(`${apiBase}/api/print-jobs/${job.id}`);
        if (!resp.ok) return;
        const data = (await resp.json()) as PrintJobState;
        setJob(data);
      } catch {
        // ignore transient poll errors
      }
    }, 350);
    return () => window.clearInterval(timer);
  }, [job]);

  const activePrinter = printers.find(p => p.id === selectedPrinterId);
  const activeTemplate = templates.find(t => t.id === selectedTemplateId) || templates[0];
  const activeProduct = products.find(p => p.gtin === selectedProductGtin);

  const handleTestLabel = async () => {
    if (!activePrinter || !activeTemplate) {
      alert('Сначала выберите принтер и макет (во вкладке «Макеты и принтеры»)');
      return;
    }
    setIsTestingLabel(true);
    try {
      const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
      const bitmaps = buildStaticBitmapsForTemplate(activeTemplate, activeProduct, productionDateStr);
      const sampleGtin = activeProduct?.gtin || '04605543012044';
      const resp = await fetch(`${apiBase}/api/print-jobs/test-label`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          printer: activePrinter,
          template: activeTemplate,
          bitmaps,
          sampleCode: `01${sampleGtin}215C/KTl\u001D91EE10\u001D92QqAyFeuP1iylBXP8L2Drnu4Tpiw2Om4KnARJ9ZoJD2I=`
        })
      });
      if (!resp.ok) throw new Error(await resp.text());
      alert('Пробная этикетка отправлена на принтер (БД не изменялась).');
    } catch (err) {
      alert('Ошибка печати пробной этикетки: ' + (err instanceof Error ? err.message : ''));
    } finally {
      setIsTestingLabel(false);
    }
  };

  const handleStartPrint = async () => {
    const conn = connections.find(c => c.id === selectedDb);
    if (!conn) {
      alert('Пожалуйста, выберите базу данных');
      return;
    }
    if (!activePrinter) {
      alert('Выберите или добавьте принтер во вкладке «Макеты и принтеры»');
      return;
    }
    if (!activeTemplate) {
      alert('Выберите макет этикетки');
      return;
    }
    const qty = Number(quantity);
    if (!qty || qty <= 0) {
      alert('Укажите корректное количество этикеток');
      return;
    }

    setIsStarting(true);
    try {
      const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
      const bitmaps = buildStaticBitmapsForTemplate(activeTemplate, activeProduct, productionDateStr);
      const resp = await fetch(`${apiBase}/api/print-jobs/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connection: conn,
          selectedGtin: selectedProductGtin,
          expirationDays: expirationDays ? Number(expirationDays) : null,
          quantity: qty,
          printer: activePrinter,
          template: activeTemplate,
          bitmaps
        })
      });
      if (!resp.ok) throw new Error(await resp.text());
      const started = (await resp.json()) as PrintJobState;
      setJob(started);
    } catch (err) {
      alert('Не удалось запустить печать: ' + (err instanceof Error ? err.message : ''));
    } finally {
      setIsStarting(false);
    }
  };

  const handleStopPrint = async () => {
    if (!job || (job.status !== 'running' && job.status !== 'paused')) return;
    try {
      const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
      await fetch(`${apiBase}/api/print-jobs/${job.id}/stop`, { method: 'POST' });
    } catch {}
  };

  const isRunning = job?.status === 'running' || job?.status === 'paused';
  const progressPct = job && job.available > 0 ? Math.round((job.printed / job.available) * 100) : 0;

  return (
    <div className="space-y-6">
      {printers.length === 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-sm text-amber-800">
          <span>Для начала печати добавьте хотя бы один принтер TSC (по сети или через Windows).</span>
          <button
            type="button"
            onClick={onGoToDesigner}
            className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold"
          >
            Настроить принтер и макет →
          </button>
        </div>
      )}

      <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-200 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        <div className="space-y-1.5">
          <label className="text-sm font-semibold text-gray-700">1. База данных</label>
          <select
            className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB]"
            value={selectedDb}
            disabled={isRunning}
            onChange={e => setSelectedDb(e.target.value)}
          >
            <option value="">Выберите подключение...</option>
            {connections.map(c => (
              <option key={c.id} value={c.id}>{c.name} ({c.host})</option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label className="text-sm font-semibold text-gray-700">2. Продукция (GTIN)</label>
          <select
            className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB]"
            value={selectedProductGtin}
            disabled={isRunning}
            onChange={e => setSelectedProductGtin(e.target.value)}
          >
            <option value="all">Все наименования</option>
            {products.map(p => (
              <option key={p.id} value={p.gtin}>{p.name}</option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label className="text-sm font-semibold text-gray-700">3. Срок годности / период (суток)</label>
          <input
            type="number"
            min="1"
            disabled={isRunning}
            placeholder="Например: 30 (необязательно)"
            className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB]"
            value={expirationDays}
            onChange={e => setExpirationDays(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <label className="text-sm font-semibold text-gray-700">4. Принтер TSC</label>
          <select
            className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB]"
            value={selectedPrinterId}
            disabled={isRunning}
            onChange={e => setSelectedPrinterId(e.target.value)}
          >
            <option value="">Выберите принтер...</option>
            {printers.map(pr => (
              <option key={pr.id} value={pr.id}>
                {pr.name} ({pr.type === 'network' ? `${pr.host}:${pr.port || 9100}` : pr.windowsPrinterName})
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label className="text-sm font-semibold text-gray-700">5. Макет этикетки</label>
          <select
            className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB]"
            value={selectedTemplateId}
            disabled={isRunning}
            onChange={e => setSelectedTemplateId(e.target.value)}
          >
            {templates.map(t => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className="text-sm font-semibold text-gray-700">6. Кол-во этикеток</label>
            <input
              type="number"
              min="1"
              max="10000"
              disabled={isRunning}
              className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB] font-bold"
              value={quantity}
              onChange={e => setQuantity(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-semibold text-gray-700">Дата на этикетке</label>
            <input
              type="date"
              disabled={isRunning}
              className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB]"
              value={productionDateStr}
              onChange={e => setProductionDateStr(e.target.value)}
            />
          </div>
        </div>

        <div className="md:col-span-2 lg:col-span-3 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-gray-100">
          <p className="text-xs text-gray-500">
            После каждой отпечатанной этикетки в <code className="font-mono">printable_codes</code> устанавливается <code className="font-mono">status = 1</code> и <code className="font-mono">dtime_status = NOW()</code>.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={isRunning || isTestingLabel || !activePrinter}
              onClick={() => void handleTestLabel()}
              className="px-4 py-2.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 text-sm font-semibold disabled:opacity-50"
            >
              {isTestingLabel ? 'Отправка...' : '🧪 Пробная этикетка (без БД)'}
            </button>
            {!isRunning ? (
              <button
                type="button"
                disabled={isStarting}
                onClick={() => void handleStartPrint()}
                className="px-6 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow-md active:scale-95 disabled:opacity-50"
              >
                {isStarting ? 'Запуск...' : '🖨️ Запустить печать'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleStopPrint()}
                className="px-6 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-sm shadow-md active:scale-95"
              >
                ⏹ Остановить печать
              </button>
            )}
          </div>
        </div>
      </div>

      {job && (
        <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-200 space-y-3 animate-fadeIn">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-bold text-gray-800">
              {job.status === 'running' && '🖨️ Идёт печать...'}
              {job.status === 'paused' && '⏸️ Пауза: ожидание готовности принтера...'}
              {job.status === 'completed' && '✅ Печать завершена'}
              {job.status === 'stopped' && '⏹ Печать остановлена пользователем'}
              {job.status === 'error' && '⚠️ Печать прервана из-за ошибки'}
            </div>
            <div className="text-sm font-bold text-blue-600">
              {job.printed} / {job.available} ({progressPct}%)
            </div>
          </div>

          <div className="w-full h-3 bg-gray-100 rounded-full overflow-hidden">
            <div
              className={`h-3 transition-all duration-200 ${
                job.status === 'error'
                  ? 'bg-red-500'
                  : job.status === 'paused'
                  ? 'bg-amber-500 animate-pulse'
                  : job.status === 'completed'
                  ? 'bg-emerald-500'
                  : 'bg-blue-600'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {job.lastCode && (
            <div className="text-xs text-gray-500">
              Последний отпечатанный код: <code className="font-mono text-gray-700 break-all">{job.lastCode}</code>
            </div>
          )}
          {job.error && (
            <div
              className={`text-sm rounded-lg p-3 border ${
                job.status === 'paused'
                  ? 'text-amber-800 bg-amber-50 border-amber-200'
                  : 'text-red-600 bg-red-50 border-red-200'
              }`}
            >
              {job.error}
              {job.status === 'paused' && (
                <div className="text-xs text-amber-700 mt-1">
                  Устраните проблему на принтере (снимите паузу / закройте крышку / заправьте ленту) — печать продолжится автоматически, либо нажмите «Остановить печать».
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default LabelPrintingTab;
