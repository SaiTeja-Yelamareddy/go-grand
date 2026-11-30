import React, { useState, useEffect, useMemo, useRef } from 'react';
import * as XLSX from 'xlsx';
import { Plus, Edit3, Trash2, Check, X, Shield, Upload, Search } from 'lucide-react';
import { NavigationDrawer } from '../components/NavigationDrawer';
import { Header } from '../components/Header';
import { useNotifications } from '../components/NotificationSystem';
import { INDIAN_VEHICLE_BRANDS } from '../data/indianVehicles';
import {
  syncCustomVehiclesFromSupabase,
  addCustomVehicle,
  addCustomVehiclesBulk,
  updateCustomVehicle,
  deleteCustomVehicle,
  deleteCustomVehiclesBulk,
  type CustomVehicle,
} from '../utils/vehicleStorage';

interface OwnerVehiclesProps {
  deferredPrompt?: any;
  onInstallApp?: () => void;
}

export const OwnerVehicles: React.FC<OwnerVehiclesProps> = ({
  deferredPrompt,
  onInstallApp,
}) => {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [customVehicles, setCustomVehicles] = useState<CustomVehicle[]>([]);
  const [loading, setLoading] = useState(false);
  const { notify, confirm } = useNotifications();

  const [showAddForm, setShowAddForm] = useState(false);
  const [companyInput, setCompanyInput] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [companyDropdownOpen, setCompanyDropdownOpen] = useState(false);
  const companyWrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (companyWrapperRef.current && !companyWrapperRef.current.contains(event.target as Node)) {
        setCompanyDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const companyOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of INDIAN_VEHICLE_BRANDS) {
      if (b.company === 'Other') continue;
      map.set(b.company.toLowerCase(), b.company);
    }
    for (const v of customVehicles) {
      const key = v.company.trim().toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, v.company.trim());
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
  }, [customVehicles]);

  const filteredCompanyOptions = useMemo(() => {
    const q = companyInput.trim().toLowerCase();
    if (!q) return companyOptions;
    return companyOptions.filter((c) => c.toLowerCase().includes(q));
  }, [companyInput, companyOptions]);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingCompany, setEditingCompany] = useState('');
  const [editingModel, setEditingModel] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [filterSearch, setFilterSearch] = useState('');
  const [filterCompany, setFilterCompany] = useState('ALL');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleImportExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setLoading(true);
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      if (!firstSheet) {
        throw new Error('The uploaded spreadsheet has no sheets.');
      }

      const rows = XLSX.utils.sheet_to_json<any[]>(firstSheet, { header: 1, defval: '' });
      if (!rows || rows.length === 0) {
        throw new Error('The uploaded spreadsheet is empty.');
      }

      // Detect optional header row
      const firstRow = rows[0].map((c) => String(c ?? '').trim().toLowerCase());
      const companyColAliases = ['company', 'brand', 'make', 'manufacturer', 'vehicle company', 'vehicle brand'];
      const modelColAliases = ['model', 'vehicle model', 'car model', 'model name'];
      let companyIdx = firstRow.findIndex((h) => companyColAliases.includes(h));
      let modelIdx = firstRow.findIndex((h) => modelColAliases.includes(h));
      const hasHeader = companyIdx !== -1 || modelIdx !== -1;

      if (companyIdx === -1) companyIdx = 0;
      if (modelIdx === -1) modelIdx = firstRow.length > 1 ? 1 : -1;

      const dataRows = hasHeader ? rows.slice(1) : rows;
      const entries: { company: string; model: string }[] = [];

      for (const row of dataRows) {
        if (!Array.isArray(row)) continue;
        const rawCompany = String(row[companyIdx] ?? '').trim();
        const rawModel = modelIdx >= 0 ? String(row[modelIdx] ?? '').trim() : '';

        if (rawCompany && rawModel) {
          entries.push({ company: rawCompany, model: rawModel });
        } else if (rawCompany && !rawModel && rawCompany.includes(' ')) {
          const spaceIdx = rawCompany.indexOf(' ');
          entries.push({
            company: rawCompany.slice(0, spaceIdx).trim(),
            model: rawCompany.slice(spaceIdx + 1).trim(),
          });
        }
      }

      if (entries.length === 0) {
        throw new Error('No valid vehicle rows found. Include Company and Model columns.');
      }

      const { addedCount, skippedCount } = await addCustomVehiclesBulk(entries);
      await reloadVehicles();
      notify({
        type: addedCount > 0 ? 'success' : 'info',
        title: 'Excel Import Complete',
        message:
          addedCount > 0
            ? `Imported ${addedCount} ${addedCount === 1 ? 'vehicle' : 'vehicles'}${skippedCount > 0 ? ` (${skippedCount} skipped/duplicate)` : ''}.`
            : `No new vehicles added (${skippedCount} already exist or invalid).`,
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Excel Import Failed',
        message: err?.message || 'Could not parse the selected Excel file.',
      });
    } finally {
      setLoading(false);
    }
  };

  const reloadVehicles = async () => {
    try {
      const data = await syncCustomVehiclesFromSupabase();
      setCustomVehicles(data);
    } catch (err) {
      console.error('Failed to reload custom vehicles:', err);
    }
  };

  useEffect(() => {
    reloadVehicles();
  }, []);

  const sortedVehicles = useMemo(() => {
    return [...customVehicles].sort((a, b) => {
      const cmp = a.company.localeCompare(b.company, undefined, { sensitivity: 'base' });
      return cmp !== 0 ? cmp : a.model.localeCompare(b.model, undefined, { sensitivity: 'base' });
    });
  }, [customVehicles]);

  const availableCompanies = useMemo(() => {
    const map = new Map<string, string>();
    for (const v of sortedVehicles) {
      const key = v.company.trim().toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, v.company.trim());
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
  }, [sortedVehicles]);

  const filteredVehicles = useMemo(() => {
    const q = filterSearch.trim().toLowerCase();
    return sortedVehicles.filter((v) => {
      if (filterCompany !== 'ALL' && v.company.trim().toLowerCase() !== filterCompany.toLowerCase()) {
        return false;
      }
      if (q) {
        const matchCompany = v.company.toLowerCase().includes(q);
        const matchModel = v.model.toLowerCase().includes(q);
        const matchCombined = `${v.company} ${v.model}`.toLowerCase().includes(q);
        return matchCompany || matchModel || matchCombined;
      }
      return true;
    });
  }, [sortedVehicles, filterCompany, filterSearch]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyInput.trim() || !modelInput.trim()) return;

    setLoading(true);
    try {
      await addCustomVehicle(companyInput, modelInput);
      const addedLabel = `${companyInput.trim()} ${modelInput.trim()}`;
      setCompanyInput('');
      setModelInput('');
      setShowAddForm(false);
      await reloadVehicles();
      notify({
        type: 'success',
        title: 'Vehicle Added',
        message: `"${addedLabel}" is now available in Job Sheet search.`,
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Add Vehicle Failed',
        message: err?.message || 'Could not add vehicle.',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleSaveEdit = async (id: string) => {
    if (!editingCompany.trim() || !editingModel.trim()) return;
    setLoading(true);
    try {
      await updateCustomVehicle(id, editingCompany, editingModel);
      setEditingId(null);
      setEditingCompany('');
      setEditingModel('');
      await reloadVehicles();
      notify({ type: 'success', title: 'Vehicle Updated', message: 'Vehicle name and model updated.' });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Update Failed',
        message: err?.message || 'Could not update vehicle.',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (v: CustomVehicle) => {
    const ok = await confirm({
      title: 'Delete Vehicle',
      message: `Are you sure you want to delete "${v.company} ${v.model}"?`,
      confirmText: 'Delete',
      variant: 'danger',
    });
    if (!ok) return;
    setLoading(true);
    try {
      await deleteCustomVehicle(v.id);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(v.id);
        return next;
      });
      await reloadVehicles();
      notify({ type: 'success', title: 'Vehicle Deleted', message: `"${v.company} ${v.model}" removed.` });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Delete Failed',
        message: err?.message || 'Could not delete vehicle.',
      });
    } finally {
      setLoading(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const allSelected =
    filteredVehicles.length > 0 && filteredVehicles.every((v) => selectedIds.has(v.id));

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const v of filteredVehicles) next.delete(v.id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const v of filteredVehicles) next.add(v.id);
        return next;
      });
    }
  };

  const handleBulkDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    const ok = await confirm({
      title: 'Delete Selected Vehicles',
      message: `Are you sure you want to delete ${ids.length} selected ${ids.length === 1 ? 'vehicle' : 'vehicles'}?`,
      confirmText: `Delete (${ids.length})`,
      variant: 'danger',
    });
    if (!ok) return;
    setLoading(true);
    try {
      await deleteCustomVehiclesBulk(ids);
      setSelectedIds(new Set());
      if (editingId && ids.includes(editingId)) {
        setEditingId(null);
      }
      await reloadVehicles();
      notify({
        type: 'success',
        title: 'Vehicles Deleted',
        message: `${ids.length} ${ids.length === 1 ? 'vehicle' : 'vehicles'} removed.`,
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Bulk Delete Failed',
        message: err?.message || 'Could not delete selected vehicles.',
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-black text-slate-900 dark:text-white flex flex-col select-none transition-colors">
      <Header
        mode="owner"
        showRoleBadge
        showThemeToggle
        onToggleDrawer={() => setDrawerOpen(true)}
      />

      <NavigationDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        mode="owner"
        deferredPrompt={deferredPrompt}
        onInstallApp={onInstallApp}
      />

      <main className="flex-1 px-4 py-6 max-w-2xl mx-auto w-full pb-20">
        <div className="mb-6 flex items-center justify-between">
          <div>
            <h2 className="text-xl md:text-2xl font-black text-slate-900 dark:text-white tracking-tight uppercase">
              Add / Update Vehicles
            </h2>
            <p className="text-xs font-semibold text-slate-500 dark:text-neutral-400 mt-0.5">
              Add custom vehicle companies and models for Job Sheet search ({INDIAN_VEHICLE_BRANDS.length} built-in brands included)
            </p>
          </div>
          <div className="w-10 h-10 bg-white dark:bg-[#0A0A0A] border border-slate-200 dark:border-[#1F1F1F] rounded-xl flex items-center justify-center text-slate-800 dark:text-neutral-200">
            <Shield size={20} />
          </div>
        </div>

        {/* ADD VEHICLE FORM */}
        <div className="mb-6">
          {showAddForm ? (
            <form
              onSubmit={handleAdd}
              className="bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] shadow-2xs p-4 space-y-3"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div ref={companyWrapperRef} className="relative">
                  <label className="block text-[11px] font-bold text-slate-700 dark:text-neutral-300 uppercase tracking-wider mb-1">
                    Vehicle Company / Brand
                  </label>
                  <input
                    type="text"
                    value={companyInput}
                    onFocus={() => setCompanyDropdownOpen(true)}
                    onChange={(e) => {
                      setCompanyInput(e.target.value);
                      setCompanyDropdownOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setCompanyDropdownOpen(false);
                    }}
                    placeholder="e.g. BMW, Tata, BYD"
                    autoComplete="off"
                    className="w-full min-h-[44px] px-3 bg-white dark:bg-[#121212] border border-slate-300 dark:border-[#262626] rounded-xl text-sm font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-slate-900 dark:focus:border-white"
                    autoFocus
                    required
                  />
                  {companyDropdownOpen && (
                    <div className="absolute left-0 right-0 top-full mt-1.5 z-30 bg-white dark:bg-[#121212] border border-slate-300 dark:border-[#262626] rounded-xl shadow-lg max-h-52 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1F1F1F]">
                      {filteredCompanyOptions.map((brand) => (
                        <button
                          key={brand}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setCompanyInput(brand);
                            setCompanyDropdownOpen(false);
                          }}
                          className="w-full px-3 py-2.5 text-left text-xs font-bold text-slate-800 dark:text-neutral-200 hover:bg-slate-100 dark:hover:bg-[#1C1C1C] transition-colors cursor-pointer flex items-center justify-between"
                        >
                          <span>{brand}</span>
                          {companyInput.trim().toLowerCase() === brand.toLowerCase() && (
                            <Check size={14} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                          )}
                        </button>
                      ))}
                      {companyInput.trim() &&
                        !filteredCompanyOptions.some(
                          (b) => b.toLowerCase() === companyInput.trim().toLowerCase()
                        ) && (
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => setCompanyDropdownOpen(false)}
                            className="w-full px-3 py-2.5 text-left text-xs font-extrabold text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-[#1C1C1C] transition-colors cursor-pointer"
                          >
                            Use &ldquo;{companyInput.trim()}&rdquo;
                          </button>
                        )}
                    </div>
                  )}
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 dark:text-neutral-300 uppercase tracking-wider mb-1">
                    Vehicle Model
                  </label>
                  <input
                    type="text"
                    value={modelInput}
                    onChange={(e) => setModelInput(e.target.value)}
                    placeholder="e.g. X5, Curvv, Atto 3"
                    className="w-full min-h-[44px] px-3 bg-white dark:bg-[#121212] border border-slate-300 dark:border-[#262626] rounded-xl text-sm font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-slate-900 dark:focus:border-white"
                    required
                  />
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddForm(false);
                    setCompanyInput('');
                    setModelInput('');
                  }}
                  className="px-4 min-h-[42px] rounded-xl border border-slate-300 dark:border-[#262626] bg-white dark:bg-[#121212] text-xs font-bold text-slate-700 dark:text-neutral-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="px-5 min-h-[42px] rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black text-xs font-extrabold uppercase tracking-wider cursor-pointer disabled:opacity-50"
                >
                  {loading ? 'Saving...' : 'Save Vehicle'}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddForm(true)}
                  className="w-full min-h-[48px] bg-slate-900 dark:bg-white hover:bg-slate-800 dark:hover:bg-neutral-200 text-white dark:text-black font-extrabold text-xs uppercase tracking-wider rounded-2xl shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Plus size={18} />
                  <span>Add Vehicle Name & Model</span>
                </button>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full min-h-[48px] bg-white dark:bg-[#0A0A0A] border border-slate-300 dark:border-[#262626] hover:bg-slate-50 dark:hover:bg-[#141414] text-slate-900 dark:text-white font-extrabold text-xs uppercase tracking-wider rounded-2xl shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <Upload size={17} />
                  <span>{loading ? 'Importing...' : 'Import Excel (.xlsx / .csv)'}</span>
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                onChange={handleImportExcel}
                className="hidden"
              />
              <p className="text-[11px] font-medium text-slate-500 dark:text-neutral-400 text-center">
                Excel columns: <span className="font-bold">Company</span> &amp; <span className="font-bold">Model</span> (e.g. BMW | X5)
              </p>
            </div>
          )}
        </div>

        {/* CUSTOM VEHICLES TABLE */}
        <div className="space-y-4">
          {sortedVehicles.length === 0 ? (
            <div className="p-8 text-center bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] shadow-xs">
              <p className="text-sm font-medium text-slate-500 dark:text-neutral-400">
                No custom vehicles added yet. Tap above to add your own vehicle name and model.
              </p>
            </div>
          ) : (
            <div className="bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] shadow-2xs overflow-hidden">
              <div className="px-4 py-3 bg-slate-50 dark:bg-[#121212] border-b border-slate-200 dark:border-[#1F1F1F] space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-extrabold text-xs text-slate-900 dark:text-white uppercase tracking-wider">
                    Custom Vehicles
                  </h3>
                  <div className="flex items-center gap-2">
                    {selectedIds.size > 0 && (
                      <button
                        type="button"
                        disabled={loading}
                        onClick={handleBulkDelete}
                        className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-extrabold uppercase tracking-wider flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                      >
                        <Trash2 size={13} />
                        <span>Delete Selected ({selectedIds.size})</span>
                      </button>
                    )}
                    <span className="text-[11px] font-bold text-slate-500 dark:text-neutral-400">
                      {filteredVehicles.length === sortedVehicles.length
                        ? `${sortedVehicles.length} ${sortedVehicles.length === 1 ? 'vehicle' : 'vehicles'}`
                        : `${filteredVehicles.length} of ${sortedVehicles.length}`}
                    </span>
                  </div>
                </div>

                {/* Filter Controls */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="relative">
                    <Search
                      size={15}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-neutral-500 pointer-events-none"
                    />
                    <input
                      type="text"
                      value={filterSearch}
                      onChange={(e) => setFilterSearch(e.target.value)}
                      placeholder="Filter by company or model..."
                      aria-label="Filter vehicles by company or model"
                      className="w-full min-h-[38px] pl-9 pr-8 bg-white dark:bg-[#1A1A1A] border border-slate-300 dark:border-[#262626] rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-slate-900 dark:focus:border-white"
                    />
                    {filterSearch && (
                      <button
                        type="button"
                        onClick={() => setFilterSearch('')}
                        aria-label="Clear search filter"
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      value={filterCompany}
                      onChange={(e) => setFilterCompany(e.target.value)}
                      aria-label="Filter by company"
                      className="flex-1 min-h-[38px] px-3 bg-white dark:bg-[#1A1A1A] border border-slate-300 dark:border-[#262626] rounded-xl text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-slate-900 dark:focus:border-white cursor-pointer"
                    >
                      <option value="ALL">All Companies ({availableCompanies.length})</option>
                      {availableCompanies.map((comp) => (
                        <option key={comp} value={comp}>
                          {comp}
                        </option>
                      ))}
                    </select>
                    {(filterSearch || filterCompany !== 'ALL') && (
                      <button
                        type="button"
                        onClick={() => {
                          setFilterSearch('');
                          setFilterCompany('ALL');
                        }}
                        className="px-3 min-h-[38px] rounded-xl border border-slate-300 dark:border-[#262626] bg-white dark:bg-[#1A1A1A] text-[11px] font-bold text-slate-700 dark:text-neutral-300 hover:bg-slate-100 dark:hover:bg-[#242424] cursor-pointer shrink-0"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-[#1F1F1F] bg-slate-50/60 dark:bg-[#0F0F0F] text-[11px] font-extrabold text-slate-500 dark:text-neutral-400 uppercase tracking-wider">
                      <th className="py-2.5 pl-4 pr-2 w-10">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={toggleSelectAll}
                          aria-label="Select all vehicles"
                          className="w-4 h-4 rounded accent-slate-900 dark:accent-white cursor-pointer align-middle"
                        />
                      </th>
                      <th className="py-2.5 px-2 w-10">#</th>
                      <th className="py-2.5 px-3">Company</th>
                      <th className="py-2.5 px-3">Model</th>
                      <th className="py-2.5 pl-2 pr-4 text-right w-24">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-[#1F1F1F]">
                    {filteredVehicles.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-8 text-center">
                          <p className="text-xs font-semibold text-slate-500 dark:text-neutral-400">
                            No vehicles match your filter.
                          </p>
                        </td>
                      </tr>
                    ) : (
                      filteredVehicles.map((v, idx) => (
                      <tr
                        key={v.id}
                        className={`transition-colors ${
                          selectedIds.has(v.id)
                            ? 'bg-rose-50/50 dark:bg-rose-950/20'
                            : 'hover:bg-slate-50/70 dark:hover:bg-[#121212]/70'
                        }`}
                      >
                        <td className="py-3 pl-4 pr-2 align-middle">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(v.id)}
                            onChange={() => toggleSelect(v.id)}
                            aria-label={`Select ${v.company} ${v.model}`}
                            className="w-4 h-4 rounded accent-slate-900 dark:accent-white cursor-pointer align-middle"
                          />
                        </td>
                        <td className="py-3 px-2 text-xs font-bold text-slate-400 dark:text-neutral-500 align-middle">
                          {idx + 1}
                        </td>
                        {editingId === v.id ? (
                          <>
                            <td className="py-2 px-3 align-middle">
                              <input
                                type="text"
                                value={editingCompany}
                                onChange={(e) => setEditingCompany(e.target.value)}
                                className="w-full min-w-[90px] min-h-[38px] px-2.5 bg-white dark:bg-[#1A1A1A] border border-slate-900 dark:border-white rounded-xl text-xs font-bold text-slate-900 dark:text-white focus:outline-none"
                              />
                            </td>
                            <td className="py-2 px-3 align-middle">
                              <input
                                type="text"
                                value={editingModel}
                                onChange={(e) => setEditingModel(e.target.value)}
                                className="w-full min-w-[90px] min-h-[38px] px-2.5 bg-white dark:bg-[#1A1A1A] border border-slate-900 dark:border-white rounded-xl text-xs font-bold text-slate-900 dark:text-white focus:outline-none"
                              />
                            </td>
                            <td className="py-2 pl-2 pr-4 align-middle">
                              <div className="flex items-center justify-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleSaveEdit(v.id)}
                                  disabled={loading}
                                  className="p-2 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black min-w-[36px] min-h-[36px] flex items-center justify-center cursor-pointer"
                                  aria-label="Save vehicle"
                                >
                                  <Check size={15} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingId(null)}
                                  className="p-2 rounded-xl bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] text-slate-500 min-w-[36px] min-h-[36px] flex items-center justify-center cursor-pointer"
                                  aria-label="Cancel edit"
                                >
                                  <X size={15} />
                                </button>
                              </div>
                            </td>
                          </>
                        ) : (
                          <>
                            <td className="py-3 px-3 text-xs font-extrabold text-slate-900 dark:text-white uppercase tracking-wide align-middle">
                              {v.company}
                            </td>
                            <td className="py-3 px-3 text-sm font-bold text-slate-800 dark:text-neutral-200 align-middle">
                              {v.model}
                            </td>
                            <td className="py-3 pl-2 pr-4 align-middle">
                              <div className="flex items-center justify-end gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingId(v.id);
                                    setEditingCompany(v.company);
                                    setEditingModel(v.model);
                                  }}
                                  className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-[#1C1C1C] cursor-pointer"
                                  aria-label={`Edit ${v.model}`}
                                >
                                  <Edit3 size={15} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDelete(v)}
                                  className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                                  aria-label={`Delete ${v.model}`}
                                >
                                  <Trash2 size={15} />
                                </button>
                              </div>
                            </td>
                          </>
                        )}
                      </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
