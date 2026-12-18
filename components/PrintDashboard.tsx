import React, { useState } from 'react';
import { DbConnection, Product, getCodeStatusMeta } from '../types';
import { exportResultsToExcel } from '../services/dbService';
import ScannerSetupModal from './ScannerSetupModal';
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
}

const PrintDashboard: React.FC<PrintDashboardProps> = ({ connections, products }) => {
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
            <h2 className="text-2xl font-bold mb-6">Печать: Статистика нераспечатанных кодов</h2>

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
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 bg-white">
                                    {codeSearchResults.map((rec, idx) => {
                                        const st = Number(rec.status);
                                        const isUnprinted = codeSearchSource === 'printable_codes' && st === 0;
                                        const codesMeta = codeSearchSource === 'codes' ? getCodeStatusMeta(rec.status) : null;
                                        return (
                                            <tr
                                                key={`${rec.id ?? rec.code}-${idx}`}
                                                className={`hover:bg-blue-50/50 ${codesMeta?.isDeleted ? 'bg-red-50/50' : ''}`}
                                            >
                                                <td className="px-4 py-2.5 whitespace-nowrap">
                                                    {codesMeta ? (
                                                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${codesMeta.badgeClass}`}>
                                                            {codesMeta.label}
                                                        </span>
                                                    ) : isUnprinted ? (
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
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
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
        </div>
    );
};

export default PrintDashboard;
