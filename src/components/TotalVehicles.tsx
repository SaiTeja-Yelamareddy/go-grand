import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { MoreVertical, X, Car, Search, ChevronDown, Download, User, Trash2, Megaphone, RotateCcw } from 'lucide-react';
import { NavigationDrawer } from './NavigationDrawer';
import { Header } from './Header';
import {
  getAllJobRecords,
  syncJobsFromSupabase,
  getDeletedJobRecords,
  syncDeletedJobsFromSupabase,
  consumeAutoExpiredDeletedCount,
  getRemainingRetention,
  formatNumericDateIST,
  deleteJobRecord,
  restoreJobRecord,
  permanentlyDeleteDeletedJobRecord,
  permanentlyDeleteSelectedDeletedJobRecords,
  deleteAllDeletedJobRecords,
  type JobRecord,
  type DeletedJobRecord,
} from '../utils/draftStorage';
import { exportJobsToExcel } from '../utils/excelExport';
import { InvoiceModal } from './InvoiceModal';
import { WhatsAppSettingsModal } from './WhatsAppSettingsModal';
import { PromotionalModal } from './PromotionalModal';
import { useNotifications } from './NotificationSystem';
import { sendWhatsAppInvoicePdfViaBackend, sendVehicleReadyWhatsAppViaBackend, classifyWhatsAppError } from '../utils/invoiceUtils';
import { getUpiEnabled } from '../utils/upiStorage';

interface TotalVehiclesProps {
  mode: 'staff' | 'owner';
  deferredPrompt?: any;
  onInstallApp?: () => void;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export const TotalVehicles: React.FC<TotalVehiclesProps> = ({
  mode,
  deferredPrompt,
  onInstallApp,
}) => {
  const navigate = useNavigate();
  const { notify, notifyWhatsAppState, confirm } = useNotifications();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [allRecords, setAllRecords] = useState<JobRecord[]>([]);
  const [deletedRecords, setDeletedRecords] = useState<DeletedJobRecord[]>([]);
  const [viewMode, setViewMode] = useState<'active' | 'deleted'>('active');
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletingPermanentId, setDeletingPermanentId] = useState<string | null>(null);
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [selectedDeletedIds, setSelectedDeletedIds] = useState<string[]>([]);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedMonth, setSelectedMonth] = useState<string>('all');
  const [selectedYear, setSelectedYear] = useState<string>('all');

  const [activeMenuId, setActiveMenuId] = useState<string | null>(null);
  const [selectedVehicleDetails, setSelectedVehicleDetails] = useState<JobRecord | null>(null);
  const [selectedInvoiceRecord, setSelectedInvoiceRecord] = useState<JobRecord | null>(null);
  const [selectedDeleteRecord, setSelectedDeleteRecord] = useState<JobRecord | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showWhatsAppSettingsModal, setShowWhatsAppSettingsModal] = useState(false);
  const [showPromotionalModal, setShowPromotionalModal] = useState(false);
  const [promotionalTargetRecord, setPromotionalTargetRecord] = useState<JobRecord | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);


  const handleDeleteRecord = async () => {
    if (!selectedDeleteRecord || mode !== 'owner') return;

    setDeleteLoading(true);
    setDeleteError(null);
    try {
      await deleteJobRecord(selectedDeleteRecord.id);
      const deletedRecord = selectedDeleteRecord;
      setSelectedDeleteRecord(null);
      reloadRecords();
      notify({
        type: 'success',
        title: 'Vehicle Record Deleted',
        message: 'Vehicle moved to Deleted Vehicles. It will be permanently deleted after 7 days unless restored.',
        duration: 6000,
        actionLabel: 'Undo',
        onAction: () => { void handleUndoDelete(deletedRecord); },
      });
    } catch (err: any) {
      setDeleteError(err?.message || 'The vehicle record could not be deleted.');
      notify({ type: 'error', title: 'Delete Failed', message: err?.message || 'The vehicle record could not be deleted.' });
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleUndoDelete = async (deletedRecord: JobRecord) => {
    try {
      await restoreJobRecord(deletedRecord);
      reloadRecords();
      notify({ type: 'success', title: 'Vehicle Restored', message: 'Vehicle successfully restored.' });
    } catch (err: any) {
      notify({ type: 'error', title: 'Restore Failed', message: err?.message || 'The vehicle record could not be restored.' });
    }
  };

  const handleRestoreDeletedRecord = async (record: DeletedJobRecord) => {
    if (mode !== 'owner' || restoringId === record.id) return;
    setRestoringId(record.id);
    try {
      await restoreJobRecord(record.id);
      reloadRecords();
      notify({
        type: 'success',
        title: 'Vehicle Restored',
        message: 'Vehicle successfully restored.',
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Restore Failed',
        message: err?.message || 'The vehicle record could not be restored.',
      });
    } finally {
      setRestoringId(null);
    }
  };

  const handlePermanentDeleteDeletedRecord = async (record: DeletedJobRecord) => {
    if (mode !== 'owner' || deletingPermanentId === record.id || deletingSelected || deletingAll) return;
    const confirmed = await confirm({
      title: 'Permanently Delete Vehicle?',
      message: `Permanently delete ${record.vehicleNumber} (${record.customerName}) from Deleted Vehicles? This action cannot be undone. Active jobs will not be affected.`,
      confirmText: 'Delete Permanently',
      cancelText: 'Cancel',
      variant: 'danger',
    });
    if (!confirmed) return;

    setDeletingPermanentId(record.id);
    try {
      await permanentlyDeleteDeletedJobRecord(record.id);
      setSelectedDeletedIds((prev) => prev.filter((id) => id !== record.id));
      reloadRecords();
      notify({
        type: 'success',
        title: 'Deleted Permanently',
        message: `${record.vehicleNumber} was permanently removed from Deleted Vehicles.`,
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Permanent Delete Failed',
        message: err?.message || 'Could not permanently delete this vehicle record.',
      });
    } finally {
      setDeletingPermanentId(null);
    }
  };

  const handleToggleSelectDeleted = (id: string) => {
    setSelectedDeletedIds((prev) =>
      prev.includes(id) ? prev.filter((itemId) => itemId !== id) : [...prev, id]
    );
  };

  const handleToggleSelectAllDeleted = () => {
    if (deletedRecords.length === 0) return;
    setSelectedDeletedIds((prev) =>
      prev.length === deletedRecords.length ? [] : deletedRecords.map((item) => item.id)
    );
  };

  const handlePermanentDeleteSelected = async () => {
    const count = selectedDeletedIds.length;
    if (mode !== 'owner' || count === 0 || deletingSelected || deletingAll) return;

    const confirmed = await confirm({
      title: `Delete ${count} Selected ${count === 1 ? 'Vehicle' : 'Vehicles'} Permanently?`,
      message: `You are about to permanently delete ${count} selected deleted ${count === 1 ? 'vehicle' : 'vehicles'}. This action cannot be undone. Active vehicles will not be affected.`,
      confirmText: `Delete Selected Permanently (${count})`,
      cancelText: 'Cancel',
      variant: 'danger',
    });
    if (!confirmed) return;

    setDeletingSelected(true);
    try {
      const result = await permanentlyDeleteSelectedDeletedJobRecords(selectedDeletedIds);
      const remainingSet = new Set(result.remaining.map((r) => r.id));
      setSelectedDeletedIds((prev) => prev.filter((id) => remainingSet.has(id)));
      reloadRecords();
      if (result.failedCount > 0) {
        notify({
          type: 'warning',
          title: 'Partial Delete Completed',
          message: `${result.deletedCount} deleted permanently; ${result.failedCount} could not be removed.`,
        });
      } else {
        notify({
          type: 'success',
          title: 'Selected Vehicles Deleted Permanently',
          message: `${result.deletedCount} selected deleted ${result.deletedCount === 1 ? 'vehicle' : 'vehicles'} permanently removed.`,
        });
      }
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Delete Selected Failed',
        message: err?.message || 'Could not permanently delete selected vehicles.',
      });
    } finally {
      setDeletingSelected(false);
    }
  };

  const handleDeleteAllDeletedRecords = async () => {
    const total = deletedRecords.length;
    if (mode !== 'owner' || total === 0 || deletingAll || deletingSelected) return;

    const confirmed = await confirm({
      title: 'Empty Deleted Vehicles?',
      message: `You are about to permanently delete all ${total} deleted ${total === 1 ? 'vehicle' : 'vehicles'}. This action cannot be undone.`,
      confirmText: 'Permanently Delete All',
      cancelText: 'Cancel',
      variant: 'danger',
    });
    if (!confirmed) return;

    setDeletingAll(true);
    try {
      const result = await deleteAllDeletedJobRecords();
      setSelectedDeletedIds([]);
      reloadRecords();
      if (result.failedCount > 0) {
        notify({
          type: 'warning',
          title: 'Partial Delete Completed',
          message: `${result.deletedCount} deleted permanently; ${result.failedCount} could not be removed.`,
        });
      } else {
        notify({
          type: 'success',
          title: 'Deleted Vehicles Emptied',
          message: `All ${result.deletedCount} deleted ${result.deletedCount === 1 ? 'vehicle' : 'vehicles'} permanently removed.`,
        });
      }
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Empty Deleted Vehicles Failed',
        message: err?.message || 'Could not permanently delete all deleted vehicles.',
      });
    } finally {
      setDeletingAll(false);
    }
  };

  const reloadRecords = () => {
    const active = getAllJobRecords();
    const deleted = getDeletedJobRecords();
    setAllRecords(active);
    setDeletedRecords(deleted);
    const validIds = new Set(deleted.map((d) => d.id));
    setSelectedDeletedIds((prev) => prev.filter((id) => validIds.has(id)));
  };

  useEffect(() => {
    reloadRecords();
    syncJobsFromSupabase().then(() => {
      reloadRecords();
    });
    syncDeletedJobsFromSupabase().then(() => {
      const expiredCount = consumeAutoExpiredDeletedCount();
      reloadRecords();
      if (expiredCount > 0) {
        notify({
          type: 'info',
          title: 'Automatic 7-Day Cleanup',
          message: `${expiredCount} expired deleted ${expiredCount === 1 ? 'vehicle was' : 'vehicles were'} permanently deleted after 7 days.`,
        });
      }
    });
  }, []);

  useEffect(() => {
    if (viewMode !== 'deleted') return;
    setCountdownNowMs(Date.now());
    const timer = window.setInterval(() => {
      setCountdownNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [viewMode]);

  // Close three-dot popup when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setActiveMenuId(null);
      }
    };
    if (activeMenuId !== null) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [activeMenuId]);

  // Extract available years dynamically from records
  const availableYears = useMemo(() => {
    const yearSet = new Set<string>();
    allRecords.forEach((job) => {
      if (job.createdAt) {
        try {
          const yearStr = new Date(job.createdAt).getFullYear().toString();
          if (!isNaN(Number(yearStr))) {
            yearSet.add(yearStr);
          }
        } catch {
          // ignore
        }
      }
    });

    const years = Array.from(yearSet).sort((a, b) => Number(b) - Number(a));
    if (years.length === 0) {
      years.push(new Date().getFullYear().toString());
    }
    return years;
  }, [allRecords]);

  // Combined Filtering Pipeline (Year -> Month -> Search)
  const filteredRecords = useMemo(() => {
    return allRecords.filter((job) => {
      const jobDate = job.createdAt ? new Date(job.createdAt) : new Date();

      // 1. Year Filter
      if (selectedYear !== 'all') {
        const jobYear = jobDate.getFullYear().toString();
        if (jobYear !== selectedYear) return false;
      }

      // 2. Month Filter
      if (selectedMonth !== 'all') {
        const jobMonthIdx = jobDate.getMonth().toString();
        if (jobMonthIdx !== selectedMonth) return false;
      }

      // 3. Search Filter (Vehicle Number, Owner Name, Vehicle Name, Staff)
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const matchesVehNum = job.vehicleNumber?.toLowerCase().includes(q);
        const matchesOwner = job.customerName?.toLowerCase().includes(q);
        const matchesVehName = job.vehicleName?.toLowerCase().includes(q);
        const matchesStaff = job.createdBy?.toLowerCase().includes(q);

        if (!matchesVehNum && !matchesOwner && !matchesVehName && !matchesStaff) {
          return false;
        }
      }

      return true;
    });
  }, [allRecords, searchQuery, selectedMonth, selectedYear]);

  const formatDate = (dateStr: string) => {
    return formatNumericDateIST(dateStr);
  };

  const formatServices = (val: string[] | string | undefined) => {
    if (Array.isArray(val)) {
      return val.length > 0 ? val[0] : 'Standard Service';
    }
    if (typeof val === 'string' && val.trim()) {
      return val.split(',')[0].trim() || 'Standard Service';
    }
    return val || 'Standard Service';
  };

  const formatPrice = (priceStr: string) => {
    const clean = priceStr.replace(/[^0-9.]/g, '');
    return clean ? `₹${clean}` : priceStr.startsWith('₹') ? priceStr : `₹${priceStr}`;
  };

  const handleEdit = (item: JobRecord) => {
    setActiveMenuId(null);
    const targetPath = mode === 'owner' ? `/owner?editId=${item.id}` : `/staff?editId=${item.id}`;
    navigate(targetPath);
  };

  const handleVehicleReady = (item: JobRecord) => {
    setActiveMenuId(null);
    setSelectedVehicleDetails(item);
  };

  const handleDownloadExcel = () => {
    let fileLabel = 'GO_GRAND_Total_Vehicles';
    if (selectedYear !== 'all') {
      fileLabel += `_${selectedYear}`;
    }
    if (selectedMonth !== 'all') {
      const monthIdx = Number(selectedMonth);
      const monthName = MONTH_NAMES[monthIdx] || `Month_${selectedMonth}`;
      fileLabel += `_${monthName}`;
    }
    if (searchQuery.trim()) {
      fileLabel += `_Filtered`;
    }

    const exported = exportJobsToExcel(filteredRecords, fileLabel);
    if (!exported) {
      notify({
        type: 'warning',
        title: 'Nothing to Export',
        message: 'No vehicle records available to export.',
      });
    }
  };

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-black text-slate-900 dark:text-white flex flex-col transition-colors">
      {/* HEADER */}
      <Header
        mode={mode}
        onToggleDrawer={() => setDrawerOpen((prev) => !prev)}
      />

      {/* NAVIGATION DRAWER */}
      <NavigationDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        mode={mode}
        deferredPrompt={deferredPrompt}
        onInstallApp={onInstallApp}
      />

      {/* MAIN CONTENT */}
      <main className="flex-1 px-4 py-6 max-w-5xl mx-auto w-full">
        {/* PAGE TITLE */}
        <div className="mb-5 flex items-center justify-between flex-wrap gap-2">
          <div>
            <h2 className="text-xl md:text-2xl font-black text-slate-900 dark:text-white tracking-tight">
              Total Vehicles
            </h2>
            <p className="text-xs font-semibold text-slate-500 dark:text-neutral-400 mt-0.5">
              All registered vehicle wash records
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="text-xs font-bold text-slate-900 dark:text-white bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] px-3 py-1.5 rounded-lg">
              {viewMode === 'deleted'
                ? `Deleted: ${deletedRecords.length}`
                : `Total: ${filteredRecords.length} / ${allRecords.length}`}
            </div>
            {mode === 'owner' && (
              <>
                <button
                  type="button"
                  onClick={() => setViewMode((prev) => (prev === 'active' ? 'deleted' : 'active'))}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all shadow-xs cursor-pointer min-h-[34px] border ${
                    viewMode === 'deleted'
                      ? 'bg-amber-500 text-black border-amber-500'
                      : 'bg-white dark:bg-[#121212] text-slate-800 dark:text-neutral-200 border-slate-200 dark:border-[#262626] hover:bg-slate-50 dark:hover:bg-[#1A1A1A]'
                  }`}
                  title="View and restore deleted vehicle records"
                >
                  <RotateCcw size={14} />
                  <span>
                    {viewMode === 'deleted'
                      ? `Back to Active (${allRecords.length})`
                      : `Deleted (${deletedRecords.length})`}
                  </span>
                </button>
                <button
                  onClick={() => {
                    setPromotionalTargetRecord(null);
                    setShowPromotionalModal(true);
                  }}
                  disabled={allRecords.length === 0}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 hover:bg-rose-700 active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg text-xs font-bold transition-all shadow-xs cursor-pointer min-h-[34px]"
                  title="Send promotional WhatsApp messages to customers"
                >
                  <Megaphone size={14} />
                  <span>Promotional</span>
                </button>
                <button
                  onClick={handleDownloadExcel}
                  disabled={filteredRecords.length === 0}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 dark:bg-white hover:bg-slate-800 dark:hover:bg-neutral-200 active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed text-white dark:text-black rounded-lg text-xs font-bold transition-all shadow-xs cursor-pointer min-h-[34px]"
                  title="Download filtered vehicles in Excel format"
                >
                  <Download size={14} />
                  <span>Export Excel</span>
                </button>
              </>
            )}
          </div>
        </div>

        {mode === 'owner' && viewMode === 'deleted' ? (
          <div className="bg-white dark:bg-[#0A0A0A] border border-slate-200 dark:border-[#1F1F1F] rounded-2xl shadow-xs overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 dark:bg-[#121212] border-b border-slate-200 dark:border-[#1F1F1F] flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Deleted Vehicles ({deletedRecords.length})
                </h3>
                <p className="text-[11px] font-medium text-slate-500 dark:text-neutral-400">
                  Deleted vehicles are automatically permanently deleted after 7 days.
                </p>
              </div>
              {deletedRecords.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex items-center gap-2 px-3 min-h-[36px] rounded-xl border border-slate-200 dark:border-[#262626] bg-white dark:bg-[#0A0A0A] text-[11px] font-bold text-slate-700 dark:text-neutral-200 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={deletedRecords.length > 0 && selectedDeletedIds.length === deletedRecords.length}
                      onChange={handleToggleSelectAllDeleted}
                      disabled={deletingAll || deletingSelected}
                      className="w-4 h-4 rounded accent-rose-600 cursor-pointer"
                    />
                    <span>
                      {selectedDeletedIds.length === deletedRecords.length ? 'Deselect All' : 'Select All'}
                      {selectedDeletedIds.length > 0 ? ` (${selectedDeletedIds.length} selected)` : ''}
                    </span>
                  </label>
                  <button
                    type="button"
                    disabled={selectedDeletedIds.length === 0 || deletingSelected || deletingAll}
                    onClick={handlePermanentDeleteSelected}
                    className="px-3.5 min-h-[36px] rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-extrabold uppercase tracking-wider flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    <Trash2 size={13} />
                    <span>
                      {deletingSelected
                        ? 'Deleting Selected...'
                        : `Delete Selected Permanently (${selectedDeletedIds.length})`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={deletingAll || deletingSelected}
                    onClick={handleDeleteAllDeletedRecords}
                    className="px-3.5 min-h-[36px] rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-extrabold uppercase tracking-wider flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                  >
                    <Trash2 size={13} />
                    <span>{deletingAll ? 'Emptying...' : 'Empty Deleted Vehicles'}</span>
                  </button>
                </div>
              )}
            </div>

            {deletedRecords.length === 0 ? (
              <div className="p-8 text-center">
                <p className="text-sm font-medium text-slate-500 dark:text-neutral-400">
                  No deleted vehicle records.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-[#1F1F1F]">
                {deletedRecords.map((item) => {
                  const retention = getRemainingRetention(item.expiresAt, countdownNowMs);
                  const isBusy = restoringId === item.id || deletingPermanentId === item.id || deletingSelected || deletingAll;
                  const isSelected = selectedDeletedIds.includes(item.id);
                  return (
                    <div
                      key={item.id}
                      className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                        isSelected
                          ? 'bg-rose-50/50 dark:bg-rose-950/15'
                          : 'hover:bg-slate-50/70 dark:hover:bg-[#121212]/70'
                      }`}
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => handleToggleSelectDeleted(item.id)}
                          disabled={isBusy}
                          aria-label={`Select deleted vehicle ${item.vehicleNumber}`}
                          className="mt-1 w-4 h-4 rounded accent-rose-600 cursor-pointer shrink-0"
                        />
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-black text-slate-900 dark:text-white tracking-wide">
                              {item.vehicleNumber}
                            </span>
                            {item.vehicleName && (
                              <span className="text-xs font-semibold text-slate-600 dark:text-neutral-300">
                                ({item.vehicleName})
                              </span>
                            )}
                            <span className="text-xs font-extrabold text-emerald-700 dark:text-emerald-400">
                              ₹{item.price || '0'}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-wide ${
                                retention.expired
                                  ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                  : retention.remainingDays <= 2
                                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                  : 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300'
                              }`}
                            >
                              {retention.label}
                            </span>
                          </div>
                          <p className="text-xs font-semibold text-slate-700 dark:text-neutral-300">
                            {item.customerName} {item.phoneNumber ? `· ${item.phoneNumber}` : ''}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-neutral-400">
                            {formatServices(item.services || item.service)} · Deleted {formatDate(item.deletedAt)} · Permanent Deletion {formatDate(item.expiresAt)}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy || retention.expired}
                          onClick={() => handleRestoreDeletedRecord(item)}
                          className="px-3.5 min-h-[38px] rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black text-xs font-extrabold uppercase tracking-wider flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          <RotateCcw size={14} />
                          <span>{restoringId === item.id ? 'Restoring...' : 'Back to Active'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handlePermanentDeleteDeletedRecord(item)}
                          className="px-3 min-h-[38px] rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 hover:bg-rose-100 dark:hover:bg-rose-900/50 text-rose-700 dark:text-rose-300 text-xs font-extrabold uppercase tracking-wider flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                          aria-label={`Permanently delete ${item.vehicleNumber}`}
                        >
                          <Trash2 size={14} />
                          <span>{deletingPermanentId === item.id ? 'Deleting...' : 'Delete Permanently'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* SEARCH AND FILTERS CONTROLS */}
            <div className="bg-white dark:bg-[#0A0A0A] border border-slate-200 dark:border-[#1F1F1F] rounded-2xl p-4 sm:p-5 mb-6 shadow-xs space-y-4 transition-colors">
          {/* SEARCH BAR */}
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400 dark:text-neutral-500">
              <Search size={18} />
            </div>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search vehicle number, owner, model, or staff..."
              className="w-full min-h-[44px] pl-10 pr-10 bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] rounded-xl text-sm text-slate-900 dark:text-white font-medium placeholder-slate-400 dark:placeholder-neutral-500 focus:outline-none focus:border-slate-900 dark:focus:border-white focus:ring-1 focus:ring-slate-900 dark:focus:ring-white transition-all"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
              >
                <X size={16} />
              </button>
            )}
          </div>

          {/* YEAR & MONTH DROPDOWNS */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-slate-200 dark:border-[#1F1F1F]">
            {/* YEAR SELECTOR */}
            <div>
              <label className="block text-[11px] font-bold text-slate-900 dark:text-white uppercase tracking-wider mb-1.5">
                Filter by Year
              </label>
              <div className="relative">
                <select
                  value={selectedYear}
                  onChange={(e) => setSelectedYear(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 pr-9 bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] rounded-xl text-xs sm:text-sm text-slate-900 dark:text-white font-semibold focus:outline-none focus:border-slate-900 dark:focus:border-white appearance-none cursor-pointer"
                >
                  <option value="all">All Years</option>
                  {availableYears.map((yr) => (
                    <option key={yr} value={yr}>
                      {yr}
                    </option>
                  ))}
                </select>
                <div className="absolute inset-y-0 right-0 pr-3 flex items-center pointer-events-none text-slate-400 dark:text-neutral-500">
                  <ChevronDown size={16} />
                </div>
              </div>
            </div>

            {/* MONTH SELECTOR */}
            <div>
              <label className="block text-[11px] font-bold text-slate-900 dark:text-white uppercase tracking-wider mb-1.5">
                Filter by Month
              </label>
              <div className="relative">
                <select
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 pr-9 bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] rounded-xl text-xs sm:text-sm text-slate-900 dark:text-white font-semibold focus:outline-none focus:border-slate-900 dark:focus:border-white appearance-none cursor-pointer"
                >
                  <option value="all">All Months</option>
                  {MONTH_NAMES.map((mName, idx) => (
                    <option key={mName} value={idx.toString()}>
                      {mName}
                    </option>
                  ))}
                </select>
                <div className="absolute inset-y-0 right-0 pr-3 flex items-center pointer-events-none text-slate-400 dark:text-neutral-500">
                  <ChevronDown size={16} />
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* RECORDS LIST CONTAINER */}
        {allRecords.length === 0 ? (
          /* EMPTY STATE 1: NO RECORDS TOTAL */
          <div className="w-full bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] p-8 text-center flex flex-col items-center justify-center my-8 shadow-2xs transition-colors">
            <div className="w-14 h-14 bg-slate-100 dark:bg-[#141414] border border-slate-200 dark:border-[#222222] rounded-2xl flex items-center justify-center text-slate-500 dark:text-neutral-400 mb-4">
              <Car size={26} />
            </div>
            <h3 className="text-base font-bold text-slate-900 dark:text-white">
              No vehicles added yet
            </h3>
            <p className="text-xs text-slate-500 dark:text-neutral-400 mt-1">
              Registered vehicle wash jobs will automatically appear in this list.
            </p>
          </div>
        ) : filteredRecords.length === 0 ? (
          /* EMPTY STATE 2: NO VEHICLES MATCH FILTER */
          <div className="w-full bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] p-8 text-center flex flex-col items-center justify-center my-8 shadow-2xs transition-colors">
            <div className="w-14 h-14 bg-slate-100 dark:bg-[#141414] border border-slate-200 dark:border-[#222222] rounded-2xl flex items-center justify-center text-slate-500 dark:text-neutral-400 mb-4">
              <Search size={26} />
            </div>
            <h3 className="text-base font-bold text-slate-900 dark:text-white">
              No vehicles found
            </h3>
            <p className="text-xs text-slate-500 dark:text-neutral-400 mt-1">
              No records match your selected search or filter criteria.
            </p>
            <button
              onClick={() => {
                setSearchQuery('');
                setSelectedMonth('all');
                setSelectedYear('all');
              }}
              className="mt-4 px-4 py-2 bg-slate-900 dark:bg-white text-white dark:text-black text-xs font-bold rounded-xl cursor-pointer hover:bg-slate-800 dark:hover:bg-neutral-200 transition-colors"
            >
              Reset Filters
            </button>
          </div>
        ) : (
          /* COMPACT TABLE CONTAINER */
          <div className="w-full bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] shadow-2xs relative overflow-visible transition-colors">
            <div className="w-full relative overflow-visible">
              <table className="w-full text-left border-collapse table-fixed">
                {/* COLUMN HEADERS */}
                <thead>
                  <tr className="bg-slate-50 dark:bg-[#121212] border-b border-slate-200 dark:border-[#1F1F1F] text-[9px] sm:text-[11px] font-black text-slate-700 dark:text-neutral-300 uppercase tracking-wider">
                    <th className="py-2.5 px-1 sm:px-4 font-bold w-[12%] truncate">DATE</th>
                    <th className="py-2.5 px-1 sm:px-4 font-bold w-[15%] truncate">VEHICLE</th>
                    <th className="py-2.5 px-1 sm:px-4 font-bold w-[14%] truncate">NAME</th>
                    <th className="py-2.5 px-1 sm:px-4 font-bold w-[14%] truncate">OWNER</th>
                    <th className="py-2.5 px-1 sm:px-4 font-bold w-[16%] truncate">SERVICE</th>
                    <th className="py-2.5 px-1 sm:px-4 font-bold w-[11%] truncate">PRICE</th>
                    {mode === 'owner' && (
                      <th className="py-2.5 px-1 sm:px-4 font-bold w-[11%] truncate">STAFF</th>
                    )}
                    <th className="py-2.5 px-1 sm:px-4 font-bold text-center w-[7%]">ACTION</th>
                  </tr>
                </thead>

                {/* ROW ENTRIES */}
                <tbody className="divide-y divide-slate-200 dark:divide-[#1F1F1F] text-xs sm:text-sm font-medium text-slate-900 dark:text-white">
                  {filteredRecords.map((item, index) => {
                    const isLastRow = index === filteredRecords.length - 1 && filteredRecords.length > 1;
                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-slate-50/80 dark:hover:bg-[#141414] transition-colors relative"
                      >
                        {/* DATE */}
                        <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[9px] sm:text-xs font-bold text-slate-500 dark:text-neutral-400 truncate">
                          {formatDate(item.createdAt)}
                        </td>

                        {/* VEHICLE NUMBER */}
                        <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[10px] sm:text-sm font-bold text-slate-900 dark:text-white tracking-tight truncate">
                          {item.vehicleNumber}
                        </td>

                        {/* VEHICLE NAME */}
                        <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[10px] sm:text-sm text-slate-700 dark:text-neutral-200 truncate">
                          {item.vehicleName || '-'}
                        </td>

                        {/* OWNER NAME */}
                        <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[10px] sm:text-sm font-semibold text-slate-900 dark:text-white truncate">
                          {item.customerName}
                        </td>

                        {/* SERVICE */}
                        <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[9px] sm:text-sm text-slate-900 dark:text-white truncate">
                          <span className="inline-block px-1 sm:px-2.5 py-0.5 sm:py-1 rounded-md bg-slate-100 dark:bg-[#1A1A1A] border border-slate-200 dark:border-[#2A2A2A] text-slate-800 dark:text-neutral-200 font-medium truncate max-w-full">
                            {formatServices(item.services || item.service)}
                          </span>
                        </td>

                        {/* PRICE */}
                        <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[10px] sm:text-sm font-extrabold text-slate-900 dark:text-white truncate">
                          {formatPrice(item.price)}
                        </td>

                        {/* STAFF (IN OWNER MODE) */}
                        {mode === 'owner' && (
                          <td className="py-2.5 sm:py-4 px-1 sm:px-4 text-[10px] sm:text-xs font-semibold text-slate-900 dark:text-white truncate">
                            <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded bg-slate-100 dark:bg-[#1A1A1A] border border-slate-200 dark:border-[#2A2A2A] text-[10px] sm:text-[11px] font-bold text-slate-800 dark:text-neutral-200 truncate">
                              <User size={10} className="shrink-0 text-slate-500 dark:text-neutral-400" />
                              <span className="truncate">{item.createdBy || 'Staff'}</span>
                            </span>
                          </td>
                        )}

                        {/* THREE-DOT MENU BUTTON & FLOATING DROPDOWN POPUP */}
                        <td className="py-2 px-1 sm:px-4 text-center">
                          <div className="relative inline-block text-left">
                            <button
                              onClick={() => setActiveMenuId(activeMenuId === item.id ? null : item.id)}
                              className="w-7 h-7 sm:w-10 sm:h-10 mx-auto rounded-lg text-slate-700 dark:text-neutral-300 hover:bg-slate-100 dark:hover:bg-[#1C1C1C] flex items-center justify-center transition-colors cursor-pointer"
                              aria-label="Actions"
                            >
                              <MoreVertical size={16} className="sm:w-4 sm:h-4" />
                            </button>

                            {/* FLOATING DROPDOWN MENU ATTACHED DIRECTLY TO BUTTON */}
                            {activeMenuId === item.id && (
                              <div
                                ref={menuRef}
                                className={`absolute right-0 ${isLastRow ? 'bottom-full mb-1' : 'top-full mt-1'
                                  } z-50 w-40 sm:w-44 bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] rounded-xl shadow-2xl p-1 text-left animate-fade-in transition-colors`}
                              >
                                <button
                                  onClick={async () => {
                                    setActiveMenuId(null);
                                    const notifId = notifyWhatsAppState('sending');
                                    try {
                                      const res = await sendWhatsAppInvoicePdfViaBackend(item);
                                      notifyWhatsAppState(res.status, notifId, res.error ? { description: res.error } : undefined);
                                    } catch (err: any) {
                                      const classified = classifyWhatsAppError(err);
                                      notifyWhatsAppState(classified.status, notifId, classified.error ? { description: classified.error } : undefined);
                                    }
                                  }}
                                  className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-[#25D366] hover:bg-green-50 dark:hover:bg-green-950/40 flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  WHATSAPP BILL
                                </button>

                                <button
                                  onClick={() => {
                                    setActiveMenuId(null);
                                    setSelectedInvoiceRecord(item);
                                  }}
                                  className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-[#1C1C1C] flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  VIEW INVOICE
                                </button>

                                <button
                                  onClick={async () => {
                                    setActiveMenuId(null);
                                    if (!getUpiEnabled()) {
                                      notify({ type: 'info', title: 'UPI Disabled', message: 'UPI payments are currently disabled.' });
                                    }
                                    const notifId = notifyWhatsAppState('sending');
                                    try {
                                      const res = await sendVehicleReadyWhatsAppViaBackend(item);
                                      notifyWhatsAppState(res.status, notifId, res.error ? { description: res.error } : undefined);
                                    } catch (err: any) {
                                      const classified = classifyWhatsAppError(err);
                                      notifyWhatsAppState(classified.status, notifId, classified.error ? { description: classified.error } : undefined);
                                    }
                                  }}
                                  className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  VEHICLE READY 🚗
                                </button>

                                <button
                                  onClick={() => {
                                    setActiveMenuId(null);
                                    handleVehicleReady(item);
                                  }}
                                  className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-[#1C1C1C] flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  VEHICLE DETAILS
                                </button>

                                {mode === 'owner' && (
                                  <button
                                    onClick={() => {
                                      setActiveMenuId(null);
                                      setPromotionalTargetRecord(item);
                                      setShowPromotionalModal(true);
                                    }}
                                    className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                  >
                                    PROMO MESSAGE 📢
                                  </button>
                                )}

                                <button
                                  onClick={() => {
                                    setActiveMenuId(null);
                                    handleEdit(item);
                                  }}
                                  className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-[#1C1C1C] flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  EDIT
                                </button>

                                {mode === 'owner' && (
                                  <button
                                    onClick={() => {
                                      setActiveMenuId(null);
                                      setDeleteError(null);
                                      setSelectedDeleteRecord(item);
                                    }}
                                    className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center justify-start gap-2 tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                  >
                                    <Trash2 size={13} />
                                    DELETE
                                  </button>
                                )}
                                <button
                                  onClick={() => setActiveMenuId(null)}
                                  className="w-full h-8 px-2.5 rounded-lg text-[11px] font-bold text-slate-500 dark:text-neutral-400 hover:bg-slate-100 dark:hover:bg-[#1C1C1C] flex items-center justify-start tracking-wider uppercase transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  CLOSE
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
          </>
        )}
      </main>

      {/* VEHICLE DETAILS MODAL */}
      {selectedVehicleDetails && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => setSelectedVehicleDetails(null)}
          />
          <div className="relative z-10 w-full max-w-md bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] shadow-2xl p-6 text-left transition-colors">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-[#1F1F1F]">
              <h3 className="font-extrabold text-base text-slate-900 dark:text-white uppercase tracking-wide">
                Vehicle Record Details
              </h3>
              <button
                onClick={() => setSelectedVehicleDetails(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 dark:text-neutral-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-[#1A1A1A] cursor-pointer transition-colors"
              >
                <X size={20} />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Date</p>
                <p className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                  {formatDate(selectedVehicleDetails.createdAt)}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Vehicle Number</p>
                  <p className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedVehicleDetails.vehicleNumber}
                  </p>
                </div>

                <div>
                  <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Vehicle Name</p>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                    {selectedVehicleDetails.vehicleName || '-'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Owner Name</p>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                    {selectedVehicleDetails.customerName}
                  </p>
                </div>

                <div>
                  <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Phone Number</p>
                  <p className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedVehicleDetails.phoneNumber || '-'}
                  </p>
                </div>
              </div>

              <div>
                <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Location</p>
                <p className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                  {selectedVehicleDetails.location || '-'}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Service</p>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5">
                    {formatServices(selectedVehicleDetails.services || selectedVehicleDetails.service)}
                  </p>
                </div>

                <div>
                  <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Created By / Staff</p>
                  <p className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                    {selectedVehicleDetails.createdBy || 'Staff'}
                  </p>
                </div>
              </div>

              <div>
                <p className="text-[11px] font-bold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">Price</p>
                <p className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">
                  {formatPrice(selectedVehicleDetails.price)}
                </p>
              </div>
            </div>

            <div className="mt-6 pt-4 border-t border-slate-200 dark:border-[#1F1F1F]">
              <button
                onClick={() => setSelectedVehicleDetails(null)}
                className="w-full min-h-[48px] bg-slate-900 dark:bg-white hover:bg-slate-800 dark:hover:bg-neutral-200 active:scale-[0.99] text-white dark:text-black font-bold text-sm tracking-wider uppercase rounded-xl transition-colors cursor-pointer"
              >
                Close Details
              </button>
            </div>
          </div>
        </div>
      )}

      {selectedInvoiceRecord && (
        <InvoiceModal
          record={selectedInvoiceRecord}
          onClose={() => setSelectedInvoiceRecord(null)}
        />
      )}


      {selectedDeleteRecord && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="delete-vehicle-title">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => {
              if (!deleteLoading) setSelectedDeleteRecord(null);
            }}
          />
          <div className="relative z-10 w-full max-w-md bg-white dark:bg-[#0A0A0A] rounded-2xl border border-red-200 dark:border-red-900/60 shadow-2xl p-6 text-left">
            <h3 id="delete-vehicle-title" className="font-extrabold text-base text-red-600 dark:text-red-400 uppercase tracking-wide">
              Delete Vehicle Record?
            </h3>
            <p className="mt-3 text-sm text-slate-700 dark:text-neutral-200">
              This will move this vehicle record into Deleted Vehicles. You can restore it anytime from Deleted Vehicles.
            </p>

            {deleteError && (
              <p className="mt-4 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-3 text-xs font-semibold text-red-700 dark:text-red-300">
                {deleteError}
              </p>
            )}

            <div className="flex gap-3 mt-5">
              <button
                type="button"
                disabled={deleteLoading}
                onClick={() => setSelectedDeleteRecord(null)}
                className="flex-1 min-h-[44px] rounded-xl border border-slate-300 dark:border-[#333333] text-slate-700 dark:text-neutral-200 font-bold text-xs uppercase tracking-wider hover:bg-slate-100 dark:hover:bg-[#1A1A1A] disabled:opacity-50 cursor-pointer"
              >
                CANCEL
              </button>
              <button
                type="button"
                disabled={deleteLoading}
                onClick={handleDeleteRecord}
                className="flex-1 min-h-[44px] rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs uppercase tracking-wider disabled:opacity-50 cursor-pointer"
              >
                {deleteLoading ? 'DELETING...' : 'DELETE'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* LINKED WHATSAPP DEVICE MODAL */}
      <WhatsAppSettingsModal
        isOpen={showWhatsAppSettingsModal}
        onClose={() => setShowWhatsAppSettingsModal(false)}
      />

      {/* PROMOTIONAL WHATSAPP BROADCAST MODAL */}
      <PromotionalModal
        isOpen={showPromotionalModal}
        onClose={() => {
          setShowPromotionalModal(false);
          setPromotionalTargetRecord(null);
        }}
        records={filteredRecords.length > 0 ? filteredRecords : allRecords}
        initialTargetRecord={promotionalTargetRecord}
      />
    </div>
  );
};







