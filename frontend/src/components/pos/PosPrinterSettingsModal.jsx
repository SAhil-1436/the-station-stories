import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Printer,
  Usb,
  Cable,
  FileText,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Save,
  Scissors,
  RefreshCw,
  Shield,
  Eye,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import {
  getLocalPrinterSettings,
  saveLocalPrinterSettings,
  getLocalRestaurantSettings,
  DEFAULT_PRINTER_SETTINGS,
} from '../../db/posDatabase';
import {
  detectPrinterBrowserSupport,
  connectPrinter,
  disconnectPrinter,
  getPrinterConnectionStatus,
  buildTestPrintReceipt,
  buildEscPosReceipt,
  printEscPosReceipt,
} from '../../utils/escposPrinter';
import { downloadReceiptPdf } from '../../utils/receiptPdfGenerator';

export default function PosPrinterSettingsModal({ isOpen, onClose, onSettingsSaved }) {
  const { staff, isManager } = usePosAuth();
  const [settings, setSettings] = useState(DEFAULT_PRINTER_SETTINGS);
  const [restaurantSettings, setRestaurantSettings] = useState(null);
  const [support, setSupport] = useState(() => detectPrinterBrowserSupport());
  const [connStatus, setConnStatus] = useState(() => getPrinterConnectionStatus());

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [testingPrint, setTestingPrint] = useState(false);
  const [showRawPreview, setShowRawPreview] = useState(false);

  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pSet, rSet] = await Promise.all([
        getLocalPrinterSettings(),
        getLocalRestaurantSettings(),
      ]);
      setSettings(pSet);
      setRestaurantSettings(rSet);
      setSupport(detectPrinterBrowserSupport());
      setConnStatus(getPrinterConnectionStatus());
    } catch (e) {
      setError(e.message || 'Failed to load printer settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      loadData();
      setFeedback(null);
      setError(null);
    }
  }, [isOpen, loadData]);

  if (!isOpen) return null;

  const handlePaperWidthChange = (width) => {
    setSettings((prev) => ({
      ...prev,
      paperWidth: width,
      columns: width === '80mm' ? (prev.columns >= 42 ? prev.columns : 42) : 32,
    }));
  };

  const handleConnect = async () => {
    setError(null);
    setFeedback(null);
    setConnecting(true);
    try {
      const res = await connectPrinter(settings);
      setConnStatus(getPrinterConnectionStatus());
      setSettings((prev) => ({
        ...prev,
        vendorId: res.vendorId || prev.vendorId,
        productId: res.productId || prev.productId,
        printerLabel: res.label || prev.printerLabel,
      }));
      setFeedback(`Connected to thermal printer: ${res.label} (${res.type}). Click Save Settings to persist preferences.`);
    } catch (e) {
      setError(e.message || 'Could not connect thermal printer.');
      setConnStatus(getPrinterConnectionStatus());
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setError(null);
    setFeedback(null);
    await disconnectPrinter();
    setConnStatus(getPrinterConnectionStatus());
    setFeedback('Thermal printer disconnected safely.');
  };

  const handleSave = async () => {
    if (!isManager) {
      setError('Manager access is required to modify POS printer settings.');
      return;
    }
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const saved = await saveLocalPrinterSettings(settings, {
        actorRole: staff?.role,
        actorId: staff?.id,
      });
      setSettings(saved);
      setFeedback('Thermal printer settings saved to local database.');
      onSettingsSaved?.(saved);
    } catch (e) {
      setError(e.message || 'Failed to save printer settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestPrint = async () => {
    setTestingPrint(true);
    setError(null);
    setFeedback(null);
    try {
      const testReceipt = buildTestPrintReceipt(restaurantSettings || {});
      if (settings.connectionType === 'PDF_FALLBACK') {
        await downloadReceiptPdf(testReceipt, { width: settings.paperWidth });
        setFeedback(`Downloaded ${settings.paperWidth} test receipt PDF cleanly.`);
        return;
      }

      const res = await printEscPosReceipt(testReceipt, {
        config: settings,
        allowPromptOnPrint: true,
        autoPdfFallback: false,
      });
      setConnStatus(getPrinterConnectionStatus());
      if (res.printed) {
        setFeedback(`Test slip printed successfully to ${res.printerLabel} (${res.bytesLength} ESC/POS bytes).`);
      } else {
        setError(res.error || 'Thermal print did not complete. Check cable or switch to PDF fallback.');
      }
    } catch (e) {
      setError(e.message || 'Test print failed.');
    } finally {
      setTestingPrint(false);
    }
  };

  const testPreviewText = showRawPreview
    ? buildEscPosReceipt(buildTestPrintReceipt(restaurantSettings || {}), settings).previewText
    : '';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-plum-dark/65 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Thermal Printer Settings"
    >
      <div className="bg-ivory border border-lavender-200 rounded-3xl shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 bg-white border-b border-lavender-200 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-plum-royal text-ivory flex items-center justify-center shrink-0">
              <Printer className="w-5 h-5 text-gold" />
            </div>
            <div>
              <h2 className="font-serif text-lg font-bold text-plum-royal leading-tight">
                USB Thermal Printer Setup
              </h2>
              <p className="text-[11px] text-body-muted font-sans">
                58mm & 80mm ESC/POS Hardware + Reliable 58mm PDF Fallback
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-body-muted hover:text-plum-royal hover:bg-lavender-100 transition-colors cursor-pointer"
            aria-label="Close Printer Settings"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
          {loading ? (
            <div className="py-12 text-center text-body-muted flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-plum-royal" />
              <span>Loading printer settings...</span>
            </div>
          ) : (
            <>
              {!isManager && (
                <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2.5">
                  <Shield className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>Viewing in Cashier read-only mode. Only a signed-in POS Manager can change saved printer configuration.</span>
                </div>
              )}

              {feedback && (
                <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 flex items-start gap-2.5 font-medium">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                  <span>{feedback}</span>
                </div>
              )}

              {error && (
                <div className="p-3.5 rounded-2xl bg-rose-50 border border-rose-200 text-rose-900 flex items-start gap-2.5 font-medium">
                  <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {/* Live Hardware & Browser Compatibility Status */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-4 rounded-2xl bg-white border border-lavender-200 space-y-1.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-body-muted block">
                    Live Connection Status
                  </span>
                  <div className="flex items-center gap-2 font-semibold text-sm text-plum-royal">
                    <span className={`w-2.5 h-2.5 rounded-full ${connStatus.connected ? 'bg-emerald-500' : 'bg-amber-400'}`} />
                    <span>
                      {connStatus.connected
                        ? `Connected (${connStatus.type})`
                        : (settings.connectionType === 'PDF_FALLBACK' ? 'PDF Fallback Mode' : 'Not Connected')}
                    </span>
                  </div>
                  <p className="text-[11px] text-body-muted truncate">
                    {connStatus.label || settings.printerLabel || 'No active USB/Serial session'}
                  </p>
                </div>

                <div className="p-4 rounded-2xl bg-white border border-lavender-200 space-y-1.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-body-muted block">
                    Browser Driver Support
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${support.webUsbSupported ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                      WebUSB: {support.webUsbSupported ? 'Available' : 'Unsupported'}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${support.webSerialSupported ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                      Web Serial: {support.webSerialSupported ? 'Available' : 'Unsupported'}
                    </span>
                  </div>
                  <p className="text-[10px] text-body-muted leading-snug">{support.recommendation}</p>
                </div>
              </div>

              {/* Transport Mode */}
              <div className="p-4 rounded-2xl bg-white border border-lavender-200 space-y-3">
                <label className="text-[11px] font-bold uppercase tracking-wider text-plum-royal block">
                  1. Connection Mode
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {[
                    { id: 'PDF_FALLBACK', label: '58mm PDF Fallback', icon: FileText, sub: 'Always reliable offline PDF' },
                    { id: 'USB', label: 'Direct USB (WebUSB)', icon: Usb, sub: 'Direct bulk ESC/POS stream' },
                    { id: 'SERIAL', label: 'USB Serial / COM', icon: Cable, sub: 'Recommended for Windows/Mac drivers' },
                  ].map((opt) => {
                    const Icon = opt.icon;
                    const active = settings.connectionType === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={!isManager}
                        onClick={() => setSettings((p) => ({ ...p, connectionType: opt.id }))}
                        className={`p-3 rounded-xl border text-left transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                          active
                            ? 'bg-plum-royal text-ivory border-plum-royal shadow-sm'
                            : 'bg-lavender-50/40 text-plum-royal border-lavender-200 hover:bg-lavender-50'
                        }`}
                      >
                        <div className="flex items-center gap-2 font-semibold">
                          <Icon className={`w-4 h-4 ${active ? 'text-gold' : 'text-plum-royal'}`} />
                          <span>{opt.label}</span>
                        </div>
                        <p className={`text-[10px] mt-1 ${active ? 'text-ivory/80' : 'text-body-muted'}`}>
                          {opt.sub}
                        </p>
                      </button>
                    );
                  })}
                </div>

                {settings.connectionType !== 'PDF_FALLBACK' && (
                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-lavender-100">
                    <button
                      type="button"
                      disabled={connecting}
                      onClick={handleConnect}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-plum-royal text-ivory font-semibold hover:bg-plum-dark transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      {connecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Usb className="w-3.5 h-3.5 text-gold" />}
                      <span>{connStatus.connected ? 'Switch / Reconnect Printer' : 'Pair / Connect Printer'}</span>
                    </button>

                    {connStatus.connected && (
                      <button
                        type="button"
                        onClick={handleDisconnect}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-white border border-rose-200 text-rose-700 font-semibold hover:bg-rose-50 transition-colors cursor-pointer"
                      >
                        <span>Disconnect</span>
                      </button>
                    )}

                    {settings.connectionType === 'SERIAL' && (
                      <div className="ml-auto flex items-center gap-2">
                        <span className="text-[11px] text-body-muted font-medium">Baud Rate:</span>
                        <select
                          disabled={!isManager}
                          value={settings.baudRate}
                          onChange={(e) => setSettings((p) => ({ ...p, baudRate: Number(e.target.value) }))}
                          className="px-2.5 py-1.5 rounded-lg border border-lavender-200 bg-ivory text-plum-royal font-mono text-xs"
                        >
                          <option value={9600}>9600</option>
                          <option value={19200}>19200</option>
                          <option value={38400}>38400</option>
                          <option value={115200}>115200</option>
                        </select>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Paper Width & ESC/POS Options */}
              <div className="p-4 rounded-2xl bg-white border border-lavender-200 space-y-3">
                <label className="text-[11px] font-bold uppercase tracking-wider text-plum-royal block">
                  2. Paper Width & Cut Behaviour
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {[
                    { id: '58mm-32', width: '58mm', cols: 32, label: '58mm (32 Columns)' },
                    { id: '80mm-42', width: '80mm', cols: 42, label: '80mm (42 Columns)' },
                    { id: '80mm-48', width: '80mm', cols: 48, label: '80mm Wide (48 Cols)' },
                  ].map((pw) => {
                    const active = settings.paperWidth === pw.width && settings.columns === pw.cols;
                    return (
                      <button
                        key={pw.id}
                        type="button"
                        disabled={!isManager}
                        onClick={() => setSettings((p) => ({ ...p, paperWidth: pw.width, columns: pw.cols }))}
                        className={`px-3 py-2.5 rounded-xl border text-center font-semibold transition-all cursor-pointer disabled:opacity-60 ${
                          active
                            ? 'bg-lavender-100 border-plum-royal text-plum-royal'
                            : 'bg-white border-lavender-200 text-body-muted hover:text-plum-royal'
                        }`}
                      >
                        {pw.label}
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap gap-4 pt-2">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-plum-royal font-medium">
                    <input
                      type="checkbox"
                      disabled={!isManager}
                      checked={settings.autoCut}
                      onChange={(e) => setSettings((p) => ({ ...p, autoCut: e.target.checked }))}
                      className="rounded border-lavender-300 text-plum-royal"
                    />
                    <Scissors className="w-3.5 h-3.5 text-gold" />
                    <span>Send ESC/POS Auto-Cut (GS V)</span>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer text-plum-royal font-medium">
                    <input
                      type="checkbox"
                      disabled={!isManager}
                      checked={settings.openCashDrawer}
                      onChange={(e) => setSettings((p) => ({ ...p, openCashDrawer: e.target.checked }))}
                      className="rounded border-lavender-300 text-plum-royal"
                    />
                    <span>Pulse Cash Drawer Kick (ESC p)</span>
                  </label>
                </div>
              </div>

              {/* Mac / Windows Honesty Note */}
              <div className="p-3.5 rounded-2xl bg-lavender-50 border border-lavender-200 text-[11px] text-plum-dark space-y-1">
                <div className="font-bold text-plum-royal">Platform & Driver Notes (macOS / Windows):</div>
                <p>
                  • Direct browser USB printing uses WebUSB / Web Serial with explicit user permission (never requested automatically on load).
                </p>
                <p>
                  • On Windows, if the OS printer driver claims a USB thermal printer, either configure its virtual COM port for Web Serial or use the 58mm PDF fallback via the OS print queue.
                </p>
                <p>
                  • Print errors or disconnected cables never block billing or alter finalized bills — 58mm PDF download remains available at all times.
                </p>
              </div>

              {showRawPreview && (
                <div className="p-4 rounded-2xl bg-slate-950 text-emerald-200 font-mono text-[11px] leading-snug overflow-x-auto border border-slate-800 whitespace-pre">
                  {testPreviewText}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 bg-white border-t border-lavender-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleTestPrint}
              disabled={testingPrint}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-lavender-50 border border-lavender-200 text-plum-royal font-semibold text-xs hover:bg-lavender-100 transition-colors cursor-pointer disabled:opacity-50"
            >
              {testingPrint ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Printer className="w-3.5 h-3.5 text-gold" />}
              <span>{settings.connectionType === 'PDF_FALLBACK' ? 'Download Test PDF' : 'Print Test Slip'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowRawPreview((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-full bg-white border border-lavender-200 text-body-muted hover:text-plum-royal font-medium text-xs cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>{showRawPreview ? 'Hide ESC/POS Preview' : 'Preview ESC/POS Layout'}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-full border border-lavender-200 text-body-muted hover:text-plum-royal text-xs font-semibold cursor-pointer"
            >
              Close
            </button>

            {isManager && (
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-plum-royal text-ivory font-semibold text-xs hover:bg-plum-dark transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5 text-gold" />}
                <span>Save Settings</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
