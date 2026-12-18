import React, { useEffect, useRef, useState } from 'react';
import bwipjs from 'bwip-js';
import { DEFAULT_LABEL_TEMPLATE, LabelElement, LabelTemplate, PrinterConfig, Product } from '../types';
import { resolveElementText } from '../utils/labelBitmap';

interface LabelDesignerProps {
  templates: LabelTemplate[];
  setTemplates: React.Dispatch<React.SetStateAction<LabelTemplate[]>>;
  printers: PrinterConfig[];
  setPrinters: React.Dispatch<React.SetStateAction<PrinterConfig[]>>;
  products: Product[];
}

const DEFAULT_PREVIEW_SCALE = 7; // px per mm

const LabelDesigner: React.FC<LabelDesignerProps> = ({
  templates,
  setTemplates,
  printers,
  setPrinters,
  products
}) => {
  const [selectedTplId, setSelectedTplId] = useState<string>(templates[0]?.id || '');
  const [selectedElementId, setSelectedElementId] = useState<string>('el-dm');
  const [previewProductId, setPreviewProductId] = useState<string>(products[0]?.id || '');
  const [previewScale, setPreviewScale] = useState<number>(DEFAULT_PREVIEW_SCALE);
  const [previewSampleMode, setPreviewSampleMode] = useState<'long' | 'short'>('long');

  // Printer management state
  const [printerForm, setPrinterForm] = useState<PrinterConfig>({
    id: '',
    name: '',
    type: 'network',
    language: 'tspl',
    host: '',
    port: 9100,
    windowsPrinterName: ''
  });
  const [windowsPrinters, setWindowsPrinters] = useState<string[]>([]);
  const [testingPrinterId, setTestingPrinterId] = useState<string | null>(null);
  const [printerTestMsg, setPrinterTestMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [dmModules, setDmModules] = useState<number>(26);

  const dmCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeTemplate = templates.find(t => t.id === selectedTplId) || templates[0] || DEFAULT_LABEL_TEMPLATE;
  const activeElement = activeTemplate.elements.find(e => e.id === selectedElementId) || activeTemplate.elements[0];
  const previewProduct = products.find(p => p.id === previewProductId) || products[0];
  const sampleGtin = previewProduct?.gtin || (previewSampleMode === 'short' ? '04607001417026' : '04605543012044');
  const samplePreviewCode =
    previewSampleMode === 'short'
      ? `01${sampleGtin}215!F0+alRfCdfA\u001D939/xW`
      : `01${sampleGtin}215C/KTl\u001D91EE10\u001D92QqAyFeuP1iylBXP8L2Drnu4Tpiw2Om4KnARJ9ZoJD2I=`;

  useEffect(() => {
    if (!templates.some(t => t.id === selectedTplId) && templates.length > 0) {
      setSelectedTplId(templates[0].id);
    }
  }, [templates, selectedTplId]);

  useEffect(() => {
    const dmEl = activeTemplate.elements.find(e => e.type === 'datamatrix');
    if (!dmEl || !dmEl.visible || !dmCanvasRef.current) return;
    try {
      const text = dmEl.gs1Mode === false
        ? samplePreviewCode
        : `^FNC1${samplePreviewCode.replace(/\u001D/g, '^FNC1')}`;
      bwipjs.toCanvas(dmCanvasRef.current, {
        bcid: 'datamatrix',
        text,
        parsefnc: dmEl.gs1Mode !== false,
        scale: 1,
        padding: 0
      });
      if (dmCanvasRef.current.width > 0) {
        // bwip-js renders 2px per DataMatrix module at scale=1
        setDmModules(Math.round(dmCanvasRef.current.width / 2));
      }
    } catch {
      // fallback without FNC1
      try {
        bwipjs.toCanvas(dmCanvasRef.current, {
          bcid: 'datamatrix',
          text: samplePreviewCode,
          scale: 1,
          padding: 0
        });
        if (dmCanvasRef.current.width > 0) {
          setDmModules(Math.round(dmCanvasRef.current.width / 2));
        }
      } catch {}
    }
  }, [activeTemplate, samplePreviewCode]);

  const updateTemplate = (patch: Partial<LabelTemplate>) => {
    setTemplates(prev => prev.map(t => (t.id === activeTemplate.id ? { ...t, ...patch } : t)));
  };

  const updateElement = (elId: string, patch: Partial<LabelElement>) => {
    updateTemplate({
      elements: activeTemplate.elements.map(e => (e.id === elId ? { ...e, ...patch } : e))
    });
  };

  const handleAddTemplate = () => {
    const newTpl: LabelTemplate = {
      ...DEFAULT_LABEL_TEMPLATE,
      id: crypto.randomUUID(),
      name: `Новый макет (${templates.length + 1})`,
      elements: DEFAULT_LABEL_TEMPLATE.elements.map(e => ({ ...e, id: `${e.id}-${Date.now()}` }))
    };
    setTemplates(prev => [...prev, newTpl]);
    setSelectedTplId(newTpl.id);
  };

  const handleAddCustomText = () => {
    const el: LabelElement = {
      id: `custom-${Date.now()}`,
      type: 'customText',
      label: 'Произвольный текст',
      xMm: 3,
      yMm: 34,
      widthMm: 50,
      heightMm: 5,
      fontSizePt: 8,
      bold: false,
      text: 'Сделано в России',
      visible: true
    };
    updateTemplate({ elements: [...activeTemplate.elements, el] });
    setSelectedElementId(el.id);
  };

  const loadWindowsPrinters = async () => {
    try {
      const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
      const resp = await fetch(`${apiBase}/api/printers/windows`);
      if (!resp.ok) throw new Error(await resp.text());
      const json = await resp.json() as { printers: string[] };
      setWindowsPrinters(json.printers || []);
      if (json.printers?.length > 0 && !printerForm.windowsPrinterName) {
        setPrinterForm(p => ({ ...p, windowsPrinterName: json.printers[0] }));
      }
    } catch (err) {
      alert('Не удалось получить список принтеров Windows: ' + (err instanceof Error ? err.message : ''));
    }
  };

  const handleAddPrinter = () => {
    if (!printerForm.name.trim()) {
      alert('Введите название принтера');
      return;
    }
    if (printerForm.type === 'network' && !printerForm.host?.trim()) {
      alert('Укажите IP-адрес принтера');
      return;
    }
    if (printerForm.type === 'windows' && !printerForm.windowsPrinterName?.trim()) {
      alert('Выберите принтер Windows');
      return;
    }
    const next: PrinterConfig = {
      ...printerForm,
      id: crypto.randomUUID(),
      language: printerForm.language || 'tspl',
      port: Number(printerForm.port) || 9100
    };
    setPrinters(prev => [...prev, next]);
    setPrinterForm({ id: '', name: '', type: 'network', language: 'tspl', host: '', port: 9100, windowsPrinterName: '' });
  };

  const handleTestPrinter = async (printer: PrinterConfig) => {
    setTestingPrinterId(printer.id);
    try {
      const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
      const resp = await fetch(`${apiBase}/api/printers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ printer })
      });
      const text = await resp.text();
      if (!resp.ok) throw new Error(text);
      const json = JSON.parse(text) as { ok: boolean; message: string };
      setPrinterTestMsg(prev => ({ ...prev, [printer.id]: { ok: json.ok, text: json.message } }));
    } catch (err) {
      setPrinterTestMsg(prev => ({
        ...prev,
        [printer.id]: { ok: false, text: err instanceof Error ? err.message : 'Ошибка проверки' }
      }));
    } finally {
      setTestingPrinterId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Label Template Designer */}
      <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-200 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 pb-4">
          <div>
            <h3 className="font-bold text-gray-800 text-lg">Конструктор макета этикетки (TSPL / TSC)</h3>
            <p className="text-xs text-gray-500">Настройте размер этикетки и расположение элементов в миллиметрах</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="border border-gray-300 rounded-lg p-2 text-sm bg-[#F9FAFB]"
              value={activeTemplate.id}
              onChange={e => setSelectedTplId(e.target.value)}
            >
              {templates.map(t => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleAddTemplate}
              className="px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold"
            >
              + Новый макет
            </button>
            {templates.length > 1 && (
              <button
                type="button"
                onClick={() => setTemplates(prev => prev.filter(t => t.id !== activeTemplate.id))}
                className="px-3 py-2 rounded-lg border border-red-200 text-red-600 hover:bg-red-50 text-xs font-semibold"
              >
                Удалить
              </button>
            )}
          </div>
        </div>

        {/* Template general settings */}
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-3">
          <div className="col-span-2">
            <label className="text-[11px] font-bold text-gray-500 uppercase">Название макета</label>
            <input
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.name}
              onChange={e => updateTemplate({ name: e.target.value })}
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Ширина (мм)</label>
            <input
              type="number"
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.widthMm}
              onChange={e => updateTemplate({ widthMm: Number(e.target.value) || 58 })}
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Высота (мм)</label>
            <input
              type="number"
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.heightMm}
              onChange={e => updateTemplate({ heightMm: Number(e.target.value) || 40 })}
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Зазор (мм)</label>
            <input
              type="number"
              step="0.5"
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.gapMm}
              onChange={e => updateTemplate({ gapMm: Number(e.target.value) || 0 })}
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">DPI (TSC)</label>
            <select
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.dpi}
              onChange={e => updateTemplate({ dpi: Number(e.target.value) === 203 ? 203 : 300 })}
            >
              <option value={300}>300 dpi (TE310/MH341/MX341)</option>
              <option value={203}>203 dpi (TE200/MH241)</option>
            </select>
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Плотность (0-15)</label>
            <input
              type="number"
              min={0}
              max={15}
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.density}
              onChange={e => updateTemplate({ density: Number(e.target.value) || 10 })}
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Скорость (1-14)</label>
            <input
              type="number"
              min={1}
              max={14}
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.speed}
              onChange={e => updateTemplate({ speed: Number(e.target.value) || 4 })}
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Сдвиг X (мм)</label>
            <input
              type="number"
              step="0.5"
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.offsetXMm ?? 0}
              onChange={e => updateTemplate({ offsetXMm: Number(e.target.value) || 0 })}
              title="Калибровочный сдвиг всей этикетки по горизонтали"
            />
          </div>
          <div>
            <label className="text-[11px] font-bold text-gray-500 uppercase">Сдвиг Y (мм)</label>
            <input
              type="number"
              step="0.5"
              className="w-full border border-gray-300 rounded-lg p-1.5 text-sm"
              value={activeTemplate.offsetYMm ?? 0}
              onChange={e => updateTemplate({ offsetYMm: Number(e.target.value) || 0 })}
              title="Калибровочный сдвиг всей этикетки по вертикали (+ вниз, - вверх)"
            />
          </div>
        </div>

        {/* Visual Preview + Element Inspector */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          {/* Preview Canvas */}
          <div className="bg-slate-100 border border-gray-200 rounded-xl p-5 flex flex-col items-center gap-3 overflow-auto">
            <div className="w-full flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
              <span>Предпросмотр ({activeTemplate.widthMm}×{activeTemplate.heightMm} мм)</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPreviewScale(s => Math.max(3, s - 1))}
                  className="w-6 h-6 rounded border border-gray-300 bg-white hover:bg-gray-50 font-bold text-gray-700 flex items-center justify-center"
                  title="Уменьшить масштаб"
                >
                  −
                </button>
                <input
                  type="range"
                  min={3}
                  max={15}
                  step={1}
                  value={previewScale}
                  onChange={e => setPreviewScale(Number(e.target.value))}
                  className="w-20 accent-blue-600 cursor-pointer"
                  title="Масштаб предпросмотра"
                />
                <button
                  type="button"
                  onClick={() => setPreviewScale(s => Math.min(15, s + 1))}
                  className="w-6 h-6 rounded border border-gray-300 bg-white hover:bg-gray-50 font-bold text-gray-700 flex items-center justify-center"
                  title="Увеличить масштаб"
                >
                  +
                </button>
                <span className="font-mono text-[11px] text-gray-600 w-10 text-right">
                  {Math.round((previewScale / 5) * 100)}%
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  className="border border-gray-300 rounded px-2 py-1 bg-white text-xs"
                  value={previewSampleMode}
                  onChange={e => setPreviewSampleMode(e.target.value as 'long' | 'short')}
                  title="Формат кода для предпросмотра"
                >
                  <option value="long">Образец: 4-блочный (91/92)</option>
                  <option value="short">Образец: короткий (93)</option>
                </select>
                {products.length > 0 && (
                  <select
                    className="border border-gray-300 rounded px-2 py-1 bg-white text-xs"
                    value={previewProductId}
                    onChange={e => setPreviewProductId(e.target.value)}
                  >
                    {products.map(p => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="w-full flex justify-center overflow-auto py-1">
              <div
                className="relative bg-white shadow-md border border-dashed border-gray-400 overflow-hidden select-none shrink-0"
                style={{
                  width: activeTemplate.widthMm * previewScale,
                  height: activeTemplate.heightMm * previewScale
                }}
              >
                {activeTemplate.elements.filter(e => e.visible).map(el => {
                  const isSelected = el.id === activeElement?.id;
                  const fontPx = Math.max(6, ((el.fontSizePt || 8) / 2.8346) * previewScale);
                  return (
                    <div
                      key={el.id}
                      onClick={() => setSelectedElementId(el.id)}
                      className={`absolute cursor-pointer overflow-hidden ${isSelected ? 'ring-2 ring-blue-500 bg-blue-50/30' : 'hover:ring-1 hover:ring-gray-300'}`}
                      style={{
                        left: el.xMm * previewScale,
                        top: el.yMm * previewScale,
                        width: el.widthMm * previewScale,
                        height: el.heightMm * previewScale
                      }}
                    >
                      {el.type === 'datamatrix' ? (() => {
                        const dotsPerMm = activeTemplate.dpi === 203 ? 8 : 11.811;
                        const modDots = el.moduleSizeDots || (activeTemplate.dpi === 300 ? 6 : 4);
                        const dmSizePx = ((dmModules * modDots) / dotsPerMm) * previewScale;
                        return (
                          <canvas
                            ref={dmCanvasRef}
                            style={{
                              width: dmSizePx,
                              height: dmSizePx,
                              imageRendering: 'pixelated'
                            }}
                          />
                        );
                      })() : el.type === 'codeText' ? (() => {
                        const sampleClean = samplePreviewCode.replace(/[\u0000-\u001F\u007F]/g, '');
                        const tailLen = Number(el.tailLength ?? 10);
                        const tailPreview = tailLen > 0 ? sampleClean.slice(-tailLen) : sampleClean;
                        return (
                          <div
                            className={`font-mono text-gray-900 leading-tight break-all ${el.bold ? 'font-bold' : ''}`}
                            style={{ fontSize: fontPx }}
                          >
                            {tailPreview}
                          </div>
                        );
                      })() : (
                        <div
                          className={`text-gray-900 leading-tight break-words ${el.bold ? 'font-bold' : ''}`}
                          style={{ fontSize: fontPx }}
                        >
                          {resolveElementText(el, previewProduct)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Element List & Coordinates */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold text-gray-700">Элементы этикетки</span>
              <button
                type="button"
                onClick={handleAddCustomText}
                className="text-xs text-blue-600 hover:text-blue-800 font-semibold"
              >
                + Добавить текст
              </button>
            </div>
            <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
              {activeTemplate.elements.map(el => (
                <div
                  key={el.id}
                  onClick={() => setSelectedElementId(el.id)}
                  className={`flex items-center justify-between px-3 py-2 rounded-lg border cursor-pointer text-sm ${
                    el.id === activeElement?.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <label className="flex items-center gap-2 cursor-pointer" onClick={e => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={el.visible}
                      onChange={e => updateElement(el.id, { visible: e.target.checked })}
                    />
                    <span className={el.visible ? 'text-gray-800 font-medium' : 'text-gray-400 line-through'}>
                      {el.label}
                    </span>
                  </label>
                  <span className="text-xs font-mono text-gray-400">
                    X:{el.xMm} Y:{el.yMm} ({el.widthMm}×{el.heightMm})
                  </span>
                </div>
              ))}
            </div>

            {activeElement && (
              <div className="p-4 rounded-xl bg-gray-50 border border-gray-200 space-y-3">
                <div className="text-xs font-bold uppercase text-gray-500">Параметры: {activeElement.label}</div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="text-[11px] text-gray-500">X (мм)</label>
                    <input type="number" step="0.5" className="w-full border border-gray-300 rounded p-1.5 text-sm bg-white"
                      value={activeElement.xMm} onChange={e => updateElement(activeElement.id, { xMm: Number(e.target.value) })} />
                  </div>
                  <div>
                    <label className="text-[11px] text-gray-500">Y (мм)</label>
                    <input type="number" step="0.5" className="w-full border border-gray-300 rounded p-1.5 text-sm bg-white"
                      value={activeElement.yMm} onChange={e => updateElement(activeElement.id, { yMm: Number(e.target.value) })} />
                  </div>
                  <div>
                    <label className="text-[11px] text-gray-500">Ширина (мм)</label>
                    <input type="number" step="0.5" className="w-full border border-gray-300 rounded p-1.5 text-sm bg-white"
                      value={activeElement.widthMm} onChange={e => updateElement(activeElement.id, { widthMm: Number(e.target.value) })} />
                  </div>
                  <div>
                    <label className="text-[11px] text-gray-500">Высота (мм)</label>
                    <input type="number" step="0.5" className="w-full border border-gray-300 rounded p-1.5 text-sm bg-white"
                      value={activeElement.heightMm} onChange={e => updateElement(activeElement.id, { heightMm: Number(e.target.value) })} />
                  </div>
                </div>

                {activeElement.type === 'datamatrix' ? (
                  <div className="flex flex-wrap items-center gap-4">
                    <div>
                      <label className="text-[11px] text-gray-500 block">Модуль (точек)</label>
                      <input type="number" min={2} max={16} className="w-24 border border-gray-300 rounded p-1.5 text-sm bg-white"
                        value={activeElement.moduleSizeDots || 6}
                        onChange={e => updateElement(activeElement.id, { moduleSizeDots: Number(e.target.value) || 6 })} />
                    </div>
                    <div className="text-xs text-gray-500 mt-4">
                      ≈ {(((dmModules * (activeElement.moduleSizeDots || 6)) / (activeTemplate.dpi === 203 ? 8 : 11.811))).toFixed(1)} мм
                      ({dmModules}×{dmModules} мод. при {activeTemplate.dpi} dpi)
                    </div>
                    <label className="inline-flex items-center gap-2 text-xs text-gray-700 cursor-pointer mt-4">
                      <input type="checkbox" checked={activeElement.gs1Mode !== false}
                        onChange={e => updateElement(activeElement.id, { gs1Mode: e.target.checked })} />
                      Режим GS1 (~1 FNC1, Честный ЗНАК)
                    </label>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-4">
                    <div>
                      <label className="text-[11px] text-gray-500 block">Шрифт (pt)</label>
                      <input type="number" min={4} max={36} className="w-24 border border-gray-300 rounded p-1.5 text-sm bg-white"
                        value={activeElement.fontSizePt || 8}
                        onChange={e => updateElement(activeElement.id, { fontSizePt: Number(e.target.value) || 8 })} />
                    </div>
                    <label className="inline-flex items-center gap-2 text-xs text-gray-700 cursor-pointer mt-4">
                      <input type="checkbox" checked={!!activeElement.bold}
                        onChange={e => updateElement(activeElement.id, { bold: e.target.checked })} />
                      Жирный
                    </label>
                    {activeElement.type === 'codeText' && (
                      <div>
                        <label className="text-[11px] text-gray-500 block">Символов с конца (0 = весь)</label>
                        <input type="number" min={0} max={85} className="w-28 border border-gray-300 rounded p-1.5 text-sm bg-white"
                          value={activeElement.tailLength ?? 10}
                          onChange={e => updateElement(activeElement.id, { tailLength: Math.max(0, Number(e.target.value) || 0) })} />
                      </div>
                    )}
                    {activeElement.type === 'customText' && (
                      <div className="flex-1 min-w-[200px]">
                        <label className="text-[11px] text-gray-500 block">Текст</label>
                        <input type="text" className="w-full border border-gray-300 rounded p-1.5 text-sm bg-white"
                          value={activeElement.text || ''}
                          onChange={e => updateElement(activeElement.id, { text: e.target.value })} />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* TSC Printers Configuration */}
      <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-200 space-y-4">
        <h3 className="font-bold text-gray-800 text-lg">Принтеры этикеток (TSC MX / MH341 / TE310)</h3>

        <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end bg-gray-50 p-4 rounded-xl border border-gray-200">
          <div>
            <label className="text-xs font-semibold text-gray-600">Название</label>
            <input
              placeholder="TSC Линия 1"
              className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white"
              value={printerForm.name}
              onChange={e => setPrinterForm(p => ({ ...p, name: e.target.value }))}
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-gray-600">Язык принтера</label>
            <select
              className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white"
              value={printerForm.language || 'tspl'}
              onChange={e => setPrinterForm(p => ({ ...p, language: e.target.value as 'tspl' | 'zpl' }))}
            >
              <option value="tspl">TSPL2 (TSC)</option>
              <option value="zpl">ZPL II (Zebra / эмуляция)</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-semibold text-gray-600">Подключение</label>
            <select
              className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white"
              value={printerForm.type}
              onChange={e => {
                const t = e.target.value as 'network' | 'windows';
                setPrinterForm(p => ({ ...p, type: t }));
                if (t === 'windows' && windowsPrinters.length === 0) void loadWindowsPrinters();
              }}
            >
              <option value="network">Сеть Ethernet (TCP 9100)</option>
              <option value="windows">Принтер Windows (USB / RAW)</option>
            </select>
          </div>

          {printerForm.type === 'network' ? (
            <>
              <div>
                <label className="text-xs font-semibold text-gray-600">IP-адрес</label>
                <input
                  placeholder="192.168.1.50"
                  className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white font-mono"
                  value={printerForm.host || ''}
                  onChange={e => setPrinterForm(p => ({ ...p, host: e.target.value }))}
                />
              </div>
              <div>
                <label className="text-xs font-semibold text-gray-600">Порт</label>
                <input
                  type="number"
                  className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white font-mono"
                  value={printerForm.port || 9100}
                  onChange={e => setPrinterForm(p => ({ ...p, port: Number(e.target.value) || 9100 }))}
                />
              </div>
            </>
          ) : (
            <div className="md:col-span-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold text-gray-600">Принтер в Windows</label>
                <button type="button" onClick={() => void loadWindowsPrinters()} className="text-[11px] text-blue-600 underline">
                  Обновить список
                </button>
              </div>
              <select
                className="w-full border border-gray-300 rounded-lg p-2 text-sm bg-white"
                value={printerForm.windowsPrinterName || ''}
                onChange={e => setPrinterForm(p => ({ ...p, windowsPrinterName: e.target.value }))}
              >
                <option value="">Выберите принтер...</option>
                {windowsPrinters.map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </div>
          )}

          <button
            type="button"
            onClick={handleAddPrinter}
            className="h-[38px] bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-lg"
          >
            + Добавить принтер
          </button>
        </div>

        {printers.length > 0 && (
          <div className="divide-y divide-gray-100 border border-gray-200 rounded-xl overflow-hidden">
            {printers.map(pr => (
              <div key={pr.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-white">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-gray-800 text-sm">{pr.name}</span>
                    <span className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border ${
                      pr.language === 'zpl' ? 'bg-purple-50 text-purple-700 border-purple-200' : 'bg-blue-50 text-blue-700 border-blue-200'
                    }`}>
                      {pr.language === 'zpl' ? 'ZPL' : 'TSPL'}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500 font-mono">
                    {pr.type === 'network' ? `TCP ${pr.host}:${pr.port || 9100}` : `Windows RAW: ${pr.windowsPrinterName}`}
                  </div>
                  {printerTestMsg[pr.id] && (
                    <div className={`text-xs mt-1 ${printerTestMsg[pr.id].ok ? 'text-emerald-600' : 'text-red-600'}`}>
                      {printerTestMsg[pr.id].text}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <select
                    className="border border-gray-300 rounded-lg px-2 py-1 text-xs font-semibold bg-white"
                    value={pr.language || 'tspl'}
                    onChange={e => {
                      const lang = e.target.value as 'tspl' | 'zpl';
                      setPrinters(prev => prev.map(p => (p.id === pr.id ? { ...p, language: lang } : p)));
                    }}
                    title="Переключить язык команд (TSPL / ZPL)"
                  >
                    <option value="tspl">TSPL</option>
                    <option value="zpl">ZPL</option>
                  </select>
                  <button
                    type="button"
                    disabled={testingPrinterId === pr.id}
                    onClick={() => void handleTestPrinter(pr)}
                    className="px-3 py-1.5 rounded-lg border border-gray-300 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    {testingPrinterId === pr.id ? 'Проверка...' : 'Проверить связь'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrinters(prev => prev.filter(p => p.id !== pr.id))}
                    className="px-3 py-1.5 rounded-lg border border-red-200 text-xs font-semibold text-red-600 hover:bg-red-50"
                  >
                    Удалить
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default LabelDesigner;
