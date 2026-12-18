
import React, { useState, useEffect, useCallback } from 'react';
import Sidebar from './components/Sidebar';
import Dashboard from './components/Dashboard';
import ConnectionsManager from './components/ConnectionsManager';
import ProductsManager from './components/ProductsManager';
import FieldLabelsEditor from './components/FieldLabelsEditor';
import PrintDashboard from './components/PrintDashboard';
import MaintenanceDashboard from './components/MaintenanceDashboard';
import AggregationDashboard from './components/AggregationDashboard';
import HelpTour from './components/HelpTour';
import UpdateBanner from './components/UpdateBanner';
import { ViewMode, DbConnection, Product, CodeField, AggregationFilterPreset, LabelTemplate, PrinterConfig, DEFAULT_LABEL_TEMPLATE } from './types';

const App: React.FC = () => {
  const [activeView, setActiveView] = useState<ViewMode>(ViewMode.DASHBOARD);
  const [connections, setConnections] = useState<DbConnection[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [fieldLabels, setFieldLabels] = useState<Record<string, string>>({});
  const [labelTemplates, setLabelTemplates] = useState<LabelTemplate[]>([DEFAULT_LABEL_TEMPLATE]);
  const [printers, setPrinters] = useState<PrinterConfig[]>([]);
  const [discoveredColumns, setDiscoveredColumns] = useState<CodeField[]>([]);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [aggregationPreset, setAggregationPreset] = useState<{ data: AggregationFilterPreset; version: number } | null>(null);

  const handleOpenAggregation = useCallback((data: AggregationFilterPreset) => {
    setAggregationPreset(prev => ({ data, version: (prev?.version ?? 0) + 1 }));
    setActiveView(ViewMode.AGGREGATION);
  }, []);
  const handleColumnsLoaded = useCallback((cols: CodeField[]) => {
    setDiscoveredColumns(prev => {
      const map = new Map<string, CodeField>();
      prev.forEach(c => map.set(c.key, c));
      cols.forEach(c => map.set(c.key, c));
      return Array.from(map.values());
    });
  }, []);

  const [isInitialized, setIsInitialized] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const controllerPort = params.get('controllerPort');
    if (!controllerPort) return;

    const baseUrl = `http://127.0.0.1:${controllerPort}`;
    let shutdownSent = false;
    const controllerHeaders: HeadersInit = {
      'Content-Type': 'text/plain'
    };

    const post = async (path: string, body: string, keepalive = false) => {
      try {
        await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          body,
          headers: controllerHeaders,
          keepalive,
          mode: 'cors',
          cache: 'no-store',
          credentials: 'omit'
        });
      } catch (err) {
        // Swallow network errors – launcher will handle missing heartbeat
        console.warn('Controller request failed', err);
      }
    };

    const sendPing = () => {
      if (shutdownSent) return;
      post('/ping', 'ping', false);
    };

    const sendShutdown = () => {
      if (shutdownSent) return;
      shutdownSent = true;
      if (navigator.sendBeacon) {
        const blob = new Blob(['bye'], { type: 'text/plain' });
        navigator.sendBeacon(`${baseUrl}/shutdown`, blob);
      } else {
        post('/shutdown', 'bye', true);
      }
    };

    // Initial ping + periodic heartbeat
    sendPing();
    const heartbeatId = window.setInterval(sendPing, 5000);

    const handleBeforeUnload = () => {
      window.clearInterval(heartbeatId);
      sendShutdown();
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handleBeforeUnload);

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handleBeforeUnload);
      window.clearInterval(heartbeatId);
    };
  }, []);

  // Load data from server settings (fallback to localStorage if server unavailable)
  useEffect(() => {
    let cancelled = false;
    let retryTimeout: number | null = null;

    const attemptLoad = async (delayMs = 250) => {
      if (cancelled) return;
      try {
        const resp = await fetch('/api/settings', { cache: 'no-store' });
        if (!resp.ok) {
          throw new Error(`Failed to load settings: ${resp.status}`);
        }
        const json = await resp.json();
        if (cancelled) return;
        setConnections(json.connections || []);
        const loadedProducts = (json.products || []).map((p: any) => ({
          ...p,
          id: p.id || crypto.randomUUID()
        }));
        setProducts(loadedProducts);
        setFieldLabels(json.fieldLabels || {});
        setLabelTemplates(Array.isArray(json.labelTemplates) && json.labelTemplates.length > 0 ? json.labelTemplates : [DEFAULT_LABEL_TEMPLATE]);
        setPrinters(Array.isArray(json.printers) ? json.printers : []);
        setIsInitialized(true);
      } catch (e) {
        if (cancelled) return;
        console.warn('Cannot load settings from server, retrying…', e);
        const nextDelay = Math.min(delayMs * 1.5, 5000);
        retryTimeout = window.setTimeout(() => attemptLoad(nextDelay), nextDelay);
      }
    };

    attemptLoad();

    return () => {
      cancelled = true;
      if (retryTimeout !== null) {
        window.clearTimeout(retryTimeout);
      }
    };
  }, []);

  // Save data to server settings and localStorage when it changes (but only after initial load)
  useEffect(() => {
    if (!isInitialized) return;

    const save = async () => {
      try {
        await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connections, products, fieldLabels, labelTemplates, printers })
        });
      } catch (e) {
        console.warn('Cannot persist settings to server', e);
      }
    };

    save();
  }, [connections, products, fieldLabels, labelTemplates, printers, isInitialized]);

  return (
    <div className="flex flex-col h-screen bg-gray-50 overflow-hidden">
      <UpdateBanner />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar activeView={activeView} setActiveView={setActiveView} onOpenHelp={() => setIsHelpOpen(true)} />
        <main className="flex-1 overflow-y-auto p-8">
          <div className="max-w-7xl mx-auto">
          <div style={{ display: activeView === ViewMode.DASHBOARD ? 'block' : 'none' }}>
            <Dashboard
              connections={connections}
              products={products}
              fieldLabels={fieldLabels}
              onColumnsLoaded={handleColumnsLoaded}
              onOpenAggregation={handleOpenAggregation}
            />
          </div>
          <div style={{ display: activeView === ViewMode.AGGREGATION ? 'block' : 'none' }}>
            <AggregationDashboard
              connections={connections}
              products={products}
              fieldLabels={fieldLabels}
              preset={aggregationPreset}
            />
          </div>
          <div style={{ display: activeView === ViewMode.CONNECTIONS ? 'block' : 'none' }}>
            <ConnectionsManager connections={connections} setConnections={setConnections} />
          </div>
          <div style={{ display: activeView === ViewMode.PRODUCTS ? 'block' : 'none' }}>
            <ProductsManager products={products} setProducts={setProducts} />
          </div>
          <div style={{ display: activeView === ViewMode.PRINT ? 'block' : 'none' }}>
            <PrintDashboard
              connections={connections}
              products={products}
              labelTemplates={labelTemplates}
              setLabelTemplates={setLabelTemplates}
              printers={printers}
              setPrinters={setPrinters}
            />
          </div>
          <div style={{ display: activeView === ViewMode.FIELD_NAMES ? 'block' : 'none' }}>
            <FieldLabelsEditor
              fieldLabels={fieldLabels}
              extraFields={discoveredColumns}
              onSave={(labels) => setFieldLabels(labels)}
            />
          </div>
          <div style={{ display: activeView === ViewMode.MAINTENANCE ? 'block' : 'none' }}>
            <MaintenanceDashboard connections={connections} products={products} />
          </div>
        </div>
      </main>
    </div>
    <HelpTour isOpen={isHelpOpen} onClose={() => setIsHelpOpen(false)} setActiveView={setActiveView} />
  </div>
  );
};

export default App;
