import React, { useState, useEffect } from 'react';
import { DbConnection, LabelTemplate, PrinterConfig, Product } from '../types';
import { exportResultsToExcel } from '../services/dbService';
import ScannerSetupModal from './ScannerSetupModal';
import LabelDesigner from './LabelDesigner';
import LabelPrintingTab from './LabelPrintingTab';
import { buildStaticBitmapsForTemplate } from '../utils/labelBitmap';
import { handleScannerKeyDown, normalizeScannedCode, useScannerHotkeysGuard, useSerialScanner } from '../utils/scannerInput';

interface PrintCodeRecord {
    id?: number;
    code: string;
    status: number | string;
    dtime_ins?: string;
    dtime_status?: string;
    dtime_print?: string;
    production_date?: string;
}

interface PrintDashboardProps {
    connections: DbConnection[];
    products: Product[];
    labelTemplates: LabelTemplate[];
    setLabelTemplates: React.Dispatch<React.SetStateAction<LabelTemplate[]>>;
    printers: PrinterConfig[];
    setPrinters: React.Dispatch<React.SetStateAction<PrinterConfig[]>>;
}

const PrintDashboard: React.FC<PrintDashboardProps> = ({
    connections,
    products,
    labelTemplates,
    setLabelTemplates,
    printers,
    setPrinters
}) => {
    const [activeSubTab, setActiveSubTab] = useState<'stats' | 'print' | 'designer'>('stats');
    const [selectedDb, setSelectedDb] = useState<string>('');
    const [selectedProductGtin, setSelectedProductGtin] = useState<string>('all');
    const [expirationDays, setExpirationDays] = useState<string>('');
    const [isLoading, setIsLoading] = useState(false);
    const [results, setResults] = useState<{ gtin: string; count: number; productName: string }[]>([]);
    const [totalCount, setTotalCount] = useState<number | null>(null);

    const [codeQuery, setCodeQuery] = useState<string>('');
    const [isCodeFocused, setIsCodeFocused] = useState(false);
    const [isSearchingCode, setIsSearchingCode] = useState(false);
    const [codeSearchResults, setCodeSearchResults] = useState<PrintCodeRecord[] | null>(null);
    const [codeSearchSource, setCodeSearchSource] = useState<'printable_codes' | 'codes'>('printable_codes');
    const [codeSearchError, setCodeSearchError] = useState<string | null>(null);
    const [showScannerSetup, setShowScannerSetup] = useState(false);
    const [reprintPrinterId, setReprintPrinterId] = useState<string>(printers[0]?.id || '');
    const [reprintTemplateId, setReprintTemplateId] = useState<string>(labelTemplates[0]?.id || '');
    const [reprintingKey, setReprintingKey] = useState<string | null>(null);
    const [reprintDoneMsg, setReprintDoneMsg] = useState<string | null>(null);

    useEffect(() => {
        if (!printers.some(p => p.id === reprintPrinterId)) {
            setReprintPrinterId(printers[0]?.id || '');
        }
    }, [printers, reprintPrinterId]);

    useEffect(() => {
        if (!labelTemplates.some(t => t.id === reprintTemplateId)) {
            setReprintTemplateId(labelTemplates[0]?.id || '');
        }
    }, [labelTemplates, reprintTemplateId]);

    const handleReprintCode = async (rec: PrintCodeRecord, rowKey: string) => {
        const printer = printers.find(p => p.id === reprintPrinterId);
        const template = labelTemplates.find(t => t.id === reprintTemplateId) || labelTemplates[0];
        if (!printer) {
            alert('Сначала добавьте принтер во вкладке «Макеты и принтеры»');
            return;
        }
        if (!template) {
            alert('Не найден макет этикетки');
            return;
        }
        const conn = connections.find(c => c.id === selectedDb);
        const gtinMatch = String(rec.code || '').match(/01([0-9]{14})/);
        const product = gtinMatch ? products.find(p => p.gtin === gtinMatch[1]) : products.find(p => p.gtin === selectedProductGtin);
        const dateStr = rec.production_date ? String(rec.production_date).slice(0, 10) : new Date().toISOString().slice(0, 10);

        setReprintingKey(rowKey);
        setReprintDoneMsg(null);
        try {
            const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
            const bitmaps = buildStaticBitmapsForTemplate(template, product, dateStr);
            const resp = await fetch(`${apiBase}/api/print-jobs/reprint`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    printer,
                    template,
                    bitmaps,
                    code: rec.code,
                    connection: conn,
                    recordId: rec.id,
                    source: codeSearchSource
                })
            });
            if (!resp.ok) throw new Error(await resp.text());
            setReprintDoneMsg(`Этикетка отправлена на «${printer.name}»`);
            if (codeSearchSource === 'printable_codes' && rec.id) {
                setCodeSearchResults(prev =>
                    prev ? prev.map(item => (item.id === rec.id ? { ...item, status: 1, dtime_status: new Date().toISOString() } : item)) : prev
                );
            }
        } catch (err) {
            alert('Ошибка перепечати: ' + (err instanceof Error ? err.message : ''));
        } finally {
            setReprintingKey(null);
        }
    };

    useScannerHotkeysGuard(isCodeFocused);

    const handleCodeSearch = async (rawQuery?: string) => {
        const q = normalizeScannedCode(rawQuery ?? codeQuery);
        if (!q) return;

        if (!selectedDb) {
            alert('Пожалуйста, выберите базу данных');
            return;
        }
        const conn = connections.find(c => c.id === selectedDb);
        if (!conn) {
            alert('Подключение не найдено');
            return;
        }

        setCodeQuery(q);
        setIsSearchingCode(true);
        setCodeSearchError(null);
        try {
            const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
            const url = apiBase ? `${apiBase}/api/print-search` : `/api/print-search`;

            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    connection: conn,
                    query: q,
                    selectedGtin: selectedProductGtin
                })
            });

            if (!resp.ok) {
                throw new Error((await resp.text()) || 'Server error');
            }

            const json = await resp.json() as { records: PrintCodeRecord[]; source: 'printable_codes' | 'codes' };
            setCodeSearchResults(json.records || []);
            setCodeSearchSource(json.source || 'printable_codes');
        } catch (err) {
            console.error(err);
            setCodeSearchResults(null);
            setCodeSearchError(err instanceof Error ? err.message : 'Ошибка поиска кода');
        } finally {
            setIsSearchingCode(false);
        }
    };

    const serialScanner = useSerialScanner((scanned) => {
        setCodeQuery(scanned);
        if (selectedDb) {
            void handleCodeSearch(scanned);
        }
    });

    const handleQuery = async () => {
        if (!selectedDb) {
            alert('Пожалуйста, выберите базу данных');
            return;
        }

        const conn = connections.find(c => c.id === selectedDb);
        if (!conn) {
            alert('Подключение не найдено');
            return;
        }

        setIsLoading(true);
        try {
            const apiBase = (import.meta.env.VITE_API_BASE as string) || '';
            const url = apiBase ? `${apiBase}/api/print-summary` : `/api/print-summary`;

            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    connection: conn,
                    selectedGtin: selectedProductGtin,
                    expirationDays: expirationDays ? Number(expirationDays) : null
                })
            });

            if (!resp.ok) {
                const errText = await resp.text();
                throw new Error(errText || 'Server error');
            }

            const respJson = await resp.json() as { rows: Array<{ gtin: string; count: number }>, totalCount: number };
            const data = respJson.rows || [];

            let mappedResults = [];

            if (selectedProductGtin === 'all') {
                mappedResults = data.map(d => {
                    const prod = products.find(p => p.gtin === d.gtin);
                    return {
                        productName: prod ? prod.name : (d.gtin || 'Unknown'),
                        gtin: d.gtin || '',
                        count: d.count || 0
                    };
                });
            } else {
                const total = data.reduce((acc, curr) => acc + (curr.count || 0), 0);
                const prod = products.find(p => p.gtin === selectedProductGtin);
                mappedResults = [{
                    productName: prod ? prod.name : selectedProductGtin,
                    gtin: selectedProductGtin,
                    count: total
                }];
            }

            setResults(mappedResults);
            setTotalCount(respJson.totalCount ?? 0);
        } catch (err) {
            console.error(err);
            alert('Ошибка при выполнении запроса: ' + (err instanceof Error ? err.message : ''));
        } finally {
            setIsLoading(false);
        }
    };

    const handleExport = () => {
        if (results.length === 0) return;
        const filename = `print_summary_${selectedProductGtin}`;
        // Re-use exportResultsToExcel if needed, it works for this array structure
        exportResultsToExcel(results as any, totalCount, filename);
    };

    return (
        <div className="space-y-6 animate-fadeIn pb-12">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <h2 className="text-2xl font-bold">Печать</h2>
                <div className="inline-flex p-1 bg-gray-200/70 rounded-xl gap-1">
                    <button
                        type="button"
                        onClick={() => setActiveSubTab('stats')}
                        className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all ${
                            activeSubTab === 'stats' ? 'bg-white text-blue-600 shadow-sm' : 'text-gray-600 hover:text-gray-800'
                        }`}
                    >
                        📊 Остатки и проверка кода
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveSubTab('print')}
                        className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all ${
                            activeSubTab === 'print' ? 'bg-white text-blue-600 shadow-sm' : 'text-gray-600 hover:text-gray-800'
                        }`}
                    >
                        🖨️ Печать на TSC
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveSubTab('designer')}
                        className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all ${
                            activeSubTab === 'designer' ? 'bg-white text-blue-600 shadow-sm' : 'text-gray-600 hover:text-gray-800'
                        }`}
                    >
                        📐 Макеты и принтеры
                    </button>
                </div>
            </div>

            {activeSubTab === 'print' ? (
                <LabelPrintingTab
                    connections={connections}
                    products={products}
                    templates={labelTemplates}
                    printers={printers}
                    selectedDb={selectedDb}
                    setSelectedDb={setSelectedDb}
                    selectedProductGtin={selectedProductGtin}
                    setSelectedProductGtin={setSelectedProductGtin}
                    expirationDays={expirationDays}
                    setExpirationDays={setExpirationDays}
                    onGoToDesigner={() => setActiveSubTab('designer')}
                />
            ) : activeSubTab === 'designer' ? (
                <LabelDesigner
                    templates={labelTemplates}
                    setTemplates={setLabelTemplates}
                    printers={printers}
                    setPrinters={setPrinters}
                    products={products}
                />
            ) : (
                <>

            <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-200 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                <div className="space-y-2 lg:col-span-1" data-tour="print-db-select">
                    <label className="text-sm font-semibold text-gray-700">1. База данных</label>
                    <select
                        className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB] focus:ring-2 focus:ring-blue-500 outline-none transition-colors"
                        value={selectedDb}
                        onChange={e => setSelectedDb(e.target.value)}
                    >
                        <option value="">Выберите подключение...</option>
                        {connections.map(c => (
                            <option key={c.id} value={c.id}>{c.name} ({c.host})</option>
                        ))}
                    </select>
                </div>

                <div className="space-y-2 lg:col-span-1">
                    <label className="text-sm font-semibold text-gray-700">2. Продукция</label>
                    <select
                        className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB] focus:ring-2 focus:ring-blue-500 outline-none transition-colors"
                        value={selectedProductGtin}
                        onChange={e => setSelectedProductGtin(e.target.value)}
                    >
                        <option value="all">Все наименования</option>
                        {products.map(p => (
                            <option key={p.id} value={p.gtin}>{p.name}</option>
                        ))}
                    </select>
                </div>

                <div className="space-y-2 lg:col-span-1" data-tour="print-expiration-days">
                    <label className="text-sm font-semibold text-gray-700">3. Период от текущего момента (суток)</label>
                    <input
                        type="number"
                        min="1"
                        placeholder="Например: 30"
                        className="w-full border border-gray-300 rounded-lg p-2 bg-[#F9FAFB] focus:ring-2 focus:ring-blue-500 outline-none transition-colors"
                        value={expirationDays}
                        onChange={e => setExpirationDays(e.target.value)}
                        title="Укажите количество суток от текущего момента для выборки кодов"
                    />
                </div>

                <div className="flex items-end lg:col-span-1" data-tour="print-query-btn">
                    <button
                        disabled={isLoading}
                        onClick={handleQuery}
                        className={`w-full h-[42px] bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-lg transition-all flex items-center justify-center gap-2 ${isLoading ? 'opacity-50 cursor-not-allowed shadow-inner' : 'shadow-md active:scale-95'}`}
                    >
                        {isLoading ? (
                            <span className="animate-spin text-xl">⏳</span>
                        ) : (
                            <>
                                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                                </svg>
                                Запросить данные
                            </>
                        )}
                    </button>
                </div>
            </div>

            {/* Search specific code print status */}
            <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-200 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h3 className="font-bold text-gray-700">Проверка кода: распечатан или нет</h3>
                        <p className="text-xs text-gray-500">Введите или отсканируйте код целиком либо его часть (поиск по всем статусам)</p>
                    </div>
                    {serialScanner.isSupported && (
                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                onClick={serialScanner.isConnected ? serialScanner.disconnect : serialScanner.connect}
                                disabled={serialScanner.isConnecting}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                                    serialScanner.isConnected
                                        ? 'bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100'
                                        : 'bg-gray-50 border-gray-300 text-gray-700 hover:bg-gray-100'
                                }`}
                                title="Подключить сканер в режиме виртуального COM-порта"
                            >
                                {serialScanner.isConnecting
                                    ? 'Подключение...'
                                    : serialScanner.isConnected
                                    ? '🟢 COM-сканер подключён (Отключить)'
                                    : '🔌 Подключить COM-сканер'}
                            </button>
                            <button
                                type="button"
                                onClick={() => setShowScannerSetup(true)}
                                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-gray-200 text-gray-500 hover:text-gray-700 hover:bg-gray-50"
                                title="QR-коды настройки сканера Mindeo"
                            >
                                ⚙️ QR
                            </button>
                        </div>
                    )}
                </div>
                {serialScanner.error && (
                    <div className="text-xs text-red-600">{serialScanner.error}</div>
                )}

                <div className="flex gap-3">
                    <input
                        type="text"
                        placeholder="Отсканируйте код или введите часть (например: 01046... или серийный номер)"
                        className="flex-1 border border-gray-300 rounded-lg p-2.5 bg-[#F9FAFB] focus:ring-2 focus:ring-blue-500 outline-none transition-colors font-mono text-sm"
                        value={codeQuery}
                        onFocus={() => setIsCodeFocused(true)}
                        onBlur={() => setIsCodeFocused(false)}
                        onChange={e => setCodeQuery(normalizeScannedCode(e.target.value))}
                        onKeyDown={e => handleScannerKeyDown(e, () => void handleCodeSearch(), setCodeQuery)}
                    />
                    <button
                        type="button"
                        disabled={isSearchingCode || !codeQuery.trim()}
                        onClick={() => void handleCodeSearch()}
                        className="px-6 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg transition-colors disabled:opacity-50 shadow-sm active:scale-95"
                    >
                        {isSearchingCode ? 'Поиск...' : 'Проверить код'}
                    </button>
                </div>

                {codeSearchError && (
                    <div className="text-sm text-red-600">{codeSearchError}</div>
                )}

                {codeSearchResults !== null && (
                    codeSearchResults.length === 0 ? (
                        <div className="text-sm text-gray-500 bg-gray-50 border border-gray-200 rounded-lg p-4 text-center">
                            Код не найден ни в таблице печати (<code className="font-mono">printable_codes</code>), ни в основной таблице (<code className="font-mono">codes</code>).
                        </div>
                    ) : (
                        <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-xs">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold text-gray-600">Для перепечати:</span>
                                    <select
                                        className="border border-gray-300 rounded px-2 py-1 bg-white"
                                        value={reprintPrinterId}
                                        onChange={e => setReprintPrinterId(e.target.value)}
                                    >
                                        {printers.length === 0 && <option value="">Нет принтеров...</option>}
                                        {printers.map(p => (
                                            <option key={p.id} value={p.id}>{p.name}</option>
                                        ))}
                                    </select>
                                    <select
                                        className="border border-gray-300 rounded px-2 py-1 bg-white"
                                        value={reprintTemplateId}
                                        onChange={e => setReprintTemplateId(e.target.value)}
                                    >
                                        {labelTemplates.map(t => (
                                            <option key={t.id} value={t.id}>{t.name}</option>
                                        ))}
                                    </select>
                                </div>
                                {reprintDoneMsg && (
                                    <span className="text-emerald-700 font-semibold">✓ {reprintDoneMsg}</span>
                                )}
                            </div>

                            <div className="overflow-x-auto border border-gray-200 rounded-lg">
                                {codeSearchSource === 'codes' && (
                                    <div className="px-4 py-2 bg-blue-50 border-b border-blue-100 text-xs text-blue-800">
                                        В таблице печати (<code className="font-mono">printable_codes</code>) код не найден, но обнаружен в основной таблице <code className="font-mono">codes</code>:
                                    </div>
                                )}
                                <table className="min-w-full divide-y divide-gray-200 text-sm">
                                    <thead className="bg-gray-50 text-xs text-gray-500 uppercase">
                                        <tr>
                                            <th className="px-4 py-2.5 text-left">Состояние</th>
                                            <th className="px-4 py-2.5 text-left">Код</th>
                                            <th className="px-4 py-2.5 text-left">Добавлен</th>
                                            <th className="px-4 py-2.5 text-left">Дата печати / статуса</th>
                                            <th className="px-4 py-2.5 text-right">ID</th>
                                            <th className="px-4 py-2.5 text-right">Действие</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-100 bg-white">
                                        {codeSearchResults.map((rec, idx) => {
                                            const st = Number(rec.status);
                                            const isUnprinted = codeSearchSource === 'printable_codes' && st === 0;
                                            const rowKey = `${rec.id ?? rec.code}-${idx}`;
                                            return (
                                                <tr key={rowKey} className="hover:bg-blue-50/50">
                                                    <td className="px-4 py-2.5 whitespace-nowrap">
                                                        {isUnprinted ? (
                                                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                                                                ⏳ Не распечатан (статус 0)
                                                            </span>
                                                        ) : (
                                                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                                                                ✅ Распечатан (статус {String(rec.status ?? '')})
                                                            </span>
                                                        )}
                                                    </td>
                                                    <td className="px-4 py-2.5 font-mono text-xs text-gray-800 break-all">{rec.code}</td>
                                                    <td className="px-4 py-2.5 text-xs text-gray-500 whitespace-nowrap">
                                                        {rec.dtime_ins ? String(rec.dtime_ins).slice(0, 19) : '—'}
                                                    </td>
                                                    <td className="px-4 py-2.5 text-xs text-gray-500 whitespace-nowrap">
                                                        {(rec.dtime_print || rec.dtime_status) ? String(rec.dtime_print || rec.dtime_status).slice(0, 19) : '—'}
                                                    </td>
                                                    <td className="px-4 py-2.5 text-xs text-gray-400 font-mono text-right">{rec.id ?? '—'}</td>
                                                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                                        <button
                                                            type="button"
                                                            disabled={reprintingKey === rowKey || printers.length === 0}
                                                            onClick={() => void handleReprintCode(rec, rowKey)}
                                                            className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50 shadow-sm"
                                                            title="Отправить этот код на печать повторно"
                                                        >
                                                            {reprintingKey === rowKey ? 'Печать...' : '🖨️ Перепечатать'}
                                                        </button>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )
                )}
            </div>

            {results.length > 0 ? (
                <div className="bg-white rounded-xl shadow-md border border-gray-200 overflow-hidden animate-slideUp">
                    <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50">
                        <div className="flex items-center gap-2">
                            <div className="w-2 h-2 bg-green-500 rounded-full animate-pulse"></div>
                            <h3 className="font-bold text-gray-700 uppercase text-xs tracking-wider">Результаты поиска (остаток для печати)</h3>
                        </div>
                        <button
                            onClick={handleExport}
                            disabled={isLoading}
                            className="bg-lime-600 hover:bg-lime-700 text-white px-4 py-2 rounded-lg text-sm font-semibold transition-colors flex items-center gap-2 shadow-sm active:scale-95 disabled:opacity-50"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                            </svg>
                            Скачать сводку
                        </button>
                    </div>
                    <table className="min-w-full divide-y divide-gray-200">
                        <thead className="bg-white">
                            <tr>
                                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Наименование</th>
                                <th className="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">GTIN</th>
                                <th className="px-6 py-3 text-right text-xs font-semibold text-gray-500 uppercase tracking-wider">Осталось кодов</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100 bg-white">
                            {results.map((res, i) => (
                                <tr key={i} className="hover:bg-blue-50 transition-colors">
                                    <td className="px-6 py-4 text-sm font-medium text-gray-900">{res.productName}</td>
                                    <td className="px-6 py-4 text-sm text-gray-500 font-mono">{res.gtin}</td>
                                    <td className="px-6 py-4 text-sm text-right font-bold text-blue-600">{res.count.toLocaleString()}</td>
                                </tr>
                            ))}
                        </tbody>
                        <tfoot className="bg-gray-50 font-bold border-t border-gray-200">
                            <tr>
                                <td colSpan={2} className="px-6 py-4 text-sm text-gray-600 text-right uppercase tracking-wider">Итого кодов для печати</td>
                                <td className="px-6 py-4 text-sm text-right text-slate-900 text-lg">
                                    {(totalCount !== null ? totalCount : results.reduce((a, b) => a + b.count, 0)).toLocaleString()}
                                </td>
                            </tr>
                        </tfoot>
                    </table>
                </div>
            ) : !isLoading && totalCount !== null && (
                <div className="bg-white p-12 rounded-xl border border-gray-200 text-center animate-fadeIn">
                    <div className="inline-flex items-center justify-center w-16 h-16 bg-gray-100 rounded-full mb-4">
                        <svg xmlns="http://www.w3.org/2000/svg" className="h-8 w-8 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                        </svg>
                    </div>
                    <p className="text-gray-500 italic text-lg">Все коды для данного продукта распечатаны (или нет доступных).</p>
                </div>
            )}

            <ScannerSetupModal
                isOpen={showScannerSetup || serialScanner.needsSetupPrompt}
                onClose={() => {
                    setShowScannerSetup(false);
                    serialScanner.dismissSetupPrompt();
                }}
                onRetryConnect={() => void serialScanner.connect()}
            />
                </>
            )}
        </div>
    );
};

export default PrintDashboard;
