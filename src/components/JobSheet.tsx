import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  RotateCcw,
  CheckCircle2,
  X,
  Check,
  ChevronDown,
  Save,
  Search,
  ArrowLeft,
  User,
  Phone,
  MapPin,
  Car,
} from 'lucide-react';
import { NavigationDrawer } from './NavigationDrawer';
import { Header } from './Header';
import { saveJobRecord, updateJobRecord, getJobRecordById, lookupVehicleHistory, normalizeVehicleNumber, type JobRecord } from '../utils/draftStorage';
import { INDIAN_VEHICLE_BRANDS } from '../data/indianVehicles';
import { getCustomVehicles, syncCustomVehiclesFromSupabase, type CustomVehicle } from '../utils/vehicleStorage';
import { WhatsAppSettingsModal } from './WhatsAppSettingsModal';
import { useNotifications } from './NotificationSystem';
import { sendWhatsAppBillViaBackend, sendVehicleReadyWhatsAppViaBackend, sendVehicleReceivedWhatsAppViaBackend, classifyWhatsAppError, parsePriceNumber, generateBillNo } from '../utils/invoiceUtils';
import { getUpiEnabled } from '../utils/upiStorage';
import { getMessageTemplates, renderTemplate, SHOP_NAME, getSendPdfWithMessage } from '../utils/templateStorage';

const WhatsAppIcon: React.FC<{ className?: string }> = ({ className = 'w-[22px] h-[22px] text-[#25D366]' }) => (
  <svg
    viewBox="0 0 24 24"
    fill="currentColor"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51l-.57-.01c-.198 0-.52.074-.792.372s-1.04 1.016-1.04 2.479 1.065 2.876 1.213 3.074c.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
  </svg>
);

const SmsIcon: React.FC<{ className?: string }> = ({ className = 'w-[22px] h-[22px] text-[#2196F3]' }) => (
  <svg
    viewBox="0 0 24 24"
    fill="currentColor"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H5.17L4 17.17V4h16v12zM7 9h10v2H7zm0-3h10v2H7z" />
  </svg>
);
import { getServiceSections, syncServiceSectionsFromSupabase, type ServiceSection } from '../utils/serviceStorage';
import { getCurrentStaff } from '../config/authConfig';

interface JobSheetProps {
  mode: 'staff' | 'owner';
  deferredPrompt?: any;
  onInstallApp?: () => void;
}

interface FormState {
  vehicleNumber: string;
  customerName: string;
  phoneNumber: string;
  vehicleName: string;
  location: string;
  description: string;
  selectedServices: string[];
  price: string;
}

export const JobSheet: React.FC<JobSheetProps> = ({
  mode,
  deferredPrompt,
  onInstallApp,
}) => {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { notify, notifyWhatsAppState } = useNotifications();

  const editId = searchParams.get('editId') || searchParams.get('edit');
  const [activeJobId, setActiveJobId] = useState<string | null>(editId);
  const isEditing = Boolean(activeJobId);
  const [formData, setFormData] = useState<FormState>({
    vehicleNumber: '',
    customerName: '',
    phoneNumber: '',
    vehicleName: '',
    location: '',
    description: '',
    selectedServices: [],
    price: '',
  });

  const [saveSuccess, setSaveSuccess] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [showDropdownPicker, setShowDropdownPicker] = useState(false);
  const [serviceSearchQuery, setServiceSearchQuery] = useState('');
  const [showSuccessPopup, setShowSuccessPopup] = useState(false);
  const [savedVehNum, setSavedVehNum] = useState('');
  
  const [lastLookedUp, setLastLookedUp] = useState('');
  const [isSending, setIsSending] = useState(false);
  const isSendingRef = useRef(false);
  const isDescriptionManualRef = useRef(false);
  const vehicleNumberInputRef = useRef<HTMLInputElement>(null);
  const customerNameInputRef = useRef<HTMLInputElement>(null);
  const phoneNumberInputRef = useRef<HTMLInputElement>(null);
  const vehicleNameInputRef = useRef<HTMLInputElement>(null);
  const locationInputRef = useRef<HTMLInputElement>(null);
  const servicePickerBtnRef = useRef<HTMLButtonElement>(null);
  const descriptionInputRef = useRef<HTMLTextAreaElement>(null);
  const priceInputRef = useRef<HTMLInputElement>(null);

  const focusNextOnEnter = (
    e: React.KeyboardEvent,
    nextRef: React.RefObject<HTMLElement | null>,
    beforeFocus?: () => void
  ) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      beforeFocus?.();
      nextRef.current?.focus();
    }
  };


  const [showVehicleSuggestions, setShowVehicleSuggestions] = useState<boolean>(false);
  const [showLocationSuggestions, setShowLocationSuggestions] = useState<boolean>(false);
  const locationDropdownRef = useRef<HTMLDivElement>(null);
  const [customVehicles, setCustomVehicles] = useState<CustomVehicle[]>(() => getCustomVehicles());

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (locationDropdownRef.current && !locationDropdownRef.current.contains(event.target as Node)) {
        setShowLocationSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  useEffect(() => {
    syncCustomVehiclesFromSupabase()
      .then((list) => setCustomVehicles(list))
      .catch(() => {});
  }, []);

  const allModelOptions = useMemo(() => {
    const options: { company: string; model: string; fullName: string }[] = [];
    const seen = new Set<string>();
    const addOption = (company: string, model: string) => {
      const fullName = `${company} ${model}`;
      const key = fullName.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      options.push({ company, model, fullName });
    };

    INDIAN_VEHICLE_BRANDS.forEach((brand) => {
      if (brand.models) {
        brand.models.forEach((mod) => addOption(brand.company, mod));
      }
    });
    customVehicles.forEach((v) => addOption(v.company, v.model));
    return options;
  }, [customVehicles]);

  useEffect(() => {
    if (isEditing) return;
    
    const cleanNum = normalizeVehicleNumber(formData.vehicleNumber);

    if (cleanNum.length === 0) {
      setLastLookedUp('');
      if (!isDescriptionManualRef.current) {
        setFormData((prev) => (prev.description ? { ...prev, description: '' } : prev));
      }
      return;
    }

    if (cleanNum.length < 4 || cleanNum === lastLookedUp) return;

    const timer = setTimeout(async () => {
      try {
        const previousJob = await lookupVehicleHistory(cleanNum);
        setLastLookedUp(cleanNum);
        
        if (previousJob) {
          const vName = previousJob.vehicleName || '';
          
          setFormData((prev) => ({
            ...prev,
            customerName: prev.customerName || previousJob.customerName || '',
            phoneNumber: prev.phoneNumber || previousJob.phoneNumber || '',
            vehicleName: prev.vehicleName || vName,
            location: prev.location || previousJob.location || '',
            description: isDescriptionManualRef.current
              ? prev.description
              : (previousJob.description || ''),
          }));

          notify({
            type: 'success',
            title: 'Returning customer ✓',
            message: 'Customer details auto-filled from previous visit.',
          });
        } else {
          // If no previous job exists for that vehicle and description was not manually typed, clear description
          if (!isDescriptionManualRef.current) {
            setFormData((prev) => (prev.description ? { ...prev, description: '' } : prev));
          }
        }
      } catch (err) {
        notify({ type: 'warning', title: 'Lookup failed', message: 'Unable to check vehicle history right now.' });
      }
    }, 800);

    return () => clearTimeout(timer);
  }, [formData.vehicleNumber, isEditing, lastLookedUp, notify]);

  const searchedModels = useMemo(() => {
    const q = formData.vehicleName.toLowerCase().trim();
    if (!q) return [];
    return allModelOptions.filter(
      (opt) =>
        opt.company.toLowerCase().includes(q) ||
        opt.model.toLowerCase().includes(q) ||
        opt.fullName.toLowerCase().includes(q)
    );
  }, [formData.vehicleName, allModelOptions]);

  // Load ONLY the service sections & services created/managed in Add / Update Services from Supabase
  const [sections, setSections] = useState<ServiceSection[]>(() => getServiceSections());

  useEffect(() => {
    syncServiceSectionsFromSupabase()
      .then((data) => {
        setSections(data);
      })
      .catch(() => {});
  }, [showDropdownPicker]);

  // PRIMARY PACKAGE / SERVICE & QUICK CHIPS: Shows ONLY service section names (Supabase single source of truth)
  const packageSections = useMemo(() => {
    const list: string[] = [];
    sections.forEach((sec) => {
      if (sec.name && sec.name.trim()) {
        const sName = sec.name.trim();
        if (!list.includes(sName)) {
          list.push(sName);
        }
      }
    });
    return list;
  }, [sections]);

  const filteredPackageSections = packageSections.filter((secName) =>
    secName.toLowerCase().includes(serviceSearchQuery.toLowerCase().trim())
  );



  // Pre-fill form if editing an existing job
  useEffect(() => {
    if (activeJobId) {
      const existing = getJobRecordById(activeJobId);
      if (existing) {
        let initialServices: string[] = [];
        if (Array.isArray(existing.services)) {
          initialServices = existing.services;
        } else if (typeof existing.services === 'string' && existing.services.trim()) {
          initialServices = existing.services.split(',').map((s) => s.trim()).filter(Boolean);
        } else if (existing.service) {
          initialServices = [existing.service];
        }

        const vName = existing.vehicleName || '';
        setFormData({
          vehicleNumber: existing.vehicleNumber || '',
          customerName: existing.customerName || '',
          phoneNumber: existing.phoneNumber || '',
          vehicleName: vName,
          location: existing.location || '',
          description: existing.description || '',
          selectedServices: initialServices,
          price: existing.price || '',
        });
      }
    }
  }, [activeJobId]);

  const handleChange = (field: keyof FormState, value: any) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[field];
        return next;
      });
    }
  };


  const handleSelectPackageSection = (sectionName: string) => {
    const section = sections.find(
      (s) => s.name.trim().toLowerCase() === sectionName.trim().toLowerCase()
    );
    const serviceList = section?.services || [];
    const serviceNames = serviceList.map((s: any) => typeof s === 'string' ? s : s.name);

    setFormData((prev) => ({
      ...prev,
      selectedServices: [sectionName, ...serviceNames],
    }));
    setShowDropdownPicker(false);
    if (errors.services) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next.services;
        return next;
      });
    }
  };

  const handleToggleService = (serviceName: string) => {
    handleSelectPackageSection(serviceName);
  };



  const handleRemoveService = (serviceName: string) => {
    setFormData((prev) => {
      if (prev.selectedServices[0] === serviceName) {
        return { ...prev, selectedServices: [] };
      }
      return {
        ...prev,
        selectedServices: prev.selectedServices.filter((s) => s !== serviceName),
      };
    });
  };

  const validateForm = (): boolean => {
    const newErrors: Record<string, string> = {};

    if (!formData.vehicleNumber.trim()) {
      newErrors.vehicleNumber = 'Vehicle Number is required';
    }

    if (!formData.customerName.trim()) {
      newErrors.customerName = 'Customer Name is required';
    }

    if (!formData.phoneNumber.trim()) {
      newErrors.phoneNumber = 'Phone Number is required';
    } else {
      const cleanPhone = formData.phoneNumber.replace(/\D/g, '');
      if (cleanPhone.length < 10) {
        newErrors.phoneNumber = 'Enter a valid 10-digit mobile number';
      }
    }

    if (formData.selectedServices.length === 0) {
      newErrors.services = 'Please select at least one Service';
    }

    if (!formData.price.trim()) {
      newErrors.price = 'Price is required';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSaveDraft = async (e?: React.FormEvent, forceStatus?: string): Promise<JobRecord | null> => {
    if (e) e.preventDefault();

    if (!validateForm()) {
      notify({ type: 'warning', title: 'Missing Information', message: 'Please complete the required fields.' });
      return null;
    }

    const currentStaff = getCurrentStaff();
    const staffName = mode === 'owner' ? 'Owner' : (currentStaff?.staff_name || 'Staff');
    const staffId = mode === 'owner' ? 'owner' : (currentStaff?.id || 'staff');

    const payload = {
      vehicleNumber: formData.vehicleNumber.trim().toUpperCase(),
      customerName: formData.customerName.trim(),
      phoneNumber: formData.phoneNumber.trim(),
      vehicleName: formData.vehicleName.trim(),
      location: formData.location.trim(),
      description: formData.description.trim(),
      services: formData.selectedServices,
      price: formData.price.trim(),
      createdBy: staffName,
      createdById: staffId,
    } as any;
    if (forceStatus) {
      payload.status = forceStatus;
    }

    notify({ type: 'loading', title: isEditing ? 'Updating Vehicle...' : 'Saving Job Sheet...', message: 'Please wait while the record is saved.', duration: 2500 });
    try {
      let savedRecord: JobRecord;
      if (isEditing && activeJobId) {
        const updated = await updateJobRecord(activeJobId, payload);
        savedRecord = updated || {
          ...payload,
          id: activeJobId,
          createdAt: new Date().toISOString(),
        };
      } else {
        savedRecord = await saveJobRecord(payload);
          setActiveJobId(savedRecord.id);
      }

      notify({
        type: 'success',
        title: isEditing ? 'Record Updated' : 'Job Sheet Saved',
        message: isEditing ? 'Vehicle record has been updated successfully.' : 'Vehicle record has been added successfully.',
      });
      setSavedVehNum(formData.vehicleNumber.toUpperCase());
      setShowSuccessPopup(true);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 4000);
      return savedRecord;
    } catch {
      notify({ type: 'error', title: isEditing ? 'Unable to Update Job' : 'Unable to Save Job', message: 'Vehicle record could not be saved. Please try again.' });
      return null;
    }
  };

  const handleResetForm = () => {
    isDescriptionManualRef.current = false;
    setFormData({
      vehicleNumber: '',
      customerName: '',
      phoneNumber: '',
      vehicleName: '',
      location: '',
      description: '',
      selectedServices: [],
      price: '',
    });
    setShowVehicleSuggestions(false);
    setErrors({});
    setSaveSuccess(false);
    setActiveJobId(null);
    setLastLookedUp('');
  };

  const [showWhatsAppSettingsModal, setShowWhatsAppSettingsModal] = useState(false);

  const handleVehicleReceived = async () => {
    if (!validateForm()) return;

    const saved = await handleSaveDraft(undefined, 'received');
    if (saved) {
      const notifId = notifyWhatsAppState('sending');
      try {
        const res = await sendVehicleReceivedWhatsAppViaBackend(saved);
        notifyWhatsAppState(res.status, notifId, res.error ? { description: res.error } : undefined);
      } catch (err: any) {
        const classified = classifyWhatsAppError(err);
        notifyWhatsAppState(classified.status, notifId, classified.error ? { description: classified.error } : undefined);
      }
    }
  };

  const handleVehicleReady = async () => {
    if (!validateForm()) return;

    if (!getUpiEnabled()) {
      notify({ type: 'info', title: 'UPI Disabled', message: 'UPI payments are currently disabled.' });
    }

    const saved = await handleSaveDraft(undefined, 'ready');
    if (saved) {
      const notifId = notifyWhatsAppState('sending');
      try {
        const res = await sendVehicleReadyWhatsAppViaBackend(saved);
        notifyWhatsAppState(res.status, notifId, res.error ? { description: res.error } : undefined);
      } catch (err: any) {
        const classified = classifyWhatsAppError(err);
        notifyWhatsAppState(classified.status, notifId, classified.error ? { description: classified.error } : undefined);
      }
    }
  };

  const handleTextMessage = async () => {
    if (!validateForm()) return;

    const saved = await handleSaveDraft(undefined, 'billed');
    const cleanPhone = (saved?.phoneNumber || formData.phoneNumber).replace(/\D/g, '');
    const priceNum = parsePriceNumber(saved?.price || formData.price);
    const discountNum = saved?.discount ? parsePriceNumber(saved.discount) : 0;
    const finalAmount = Math.max(0, priceNum - discountNum);
    const servicesText = Array.isArray(saved?.services)
      ? saved.services.join(', ')
      : formData.selectedServices.join(', ');
    const billNo = saved ? (saved.billNo || generateBillNo(saved.id, saved.createdAt)) : '';

    const templates = getMessageTemplates();
    const msg = renderTemplate(templates.sms, {
      customer_name: saved?.customerName || formData.customerName,
      vehicle_model: saved?.vehicleName || formData.vehicleName,
      vehicle_number: saved?.vehicleNumber || formData.vehicleNumber,
      service: servicesText,
      amount: finalAmount,
      bill_no: billNo,
      shop_name: SHOP_NAME,
    });

    const smsUrl = `sms:+91${cleanPhone}?body=${encodeURIComponent(msg)}`;
    try {
      window.open(smsUrl, '_blank');
      notify({ type: 'success', title: 'SMS Sent', message: 'Message has been sent successfully.' });
    } catch {
      notify({ type: 'error', title: 'SMS Not Sent', message: 'The message could not be sent. Please try again.' });
    }
  };

  const handleBillWhatsApp = async () => {
    if (isSending || isSendingRef.current) return;
    if (!validateForm()) return;

    isSendingRef.current = true;
    setIsSending(true);
    try {
      const saved = await handleSaveDraft(undefined, 'billed');
      if (saved) {
        const notifId = notifyWhatsAppState('sending');
        try {
          const res = await sendWhatsAppBillViaBackend(saved);
          notifyWhatsAppState(res.status, notifId, res.error ? { description: res.error } : undefined);
        } catch (err: any) {
          const classified = classifyWhatsAppError(err);
          notifyWhatsAppState(classified.status, notifId, classified.error ? { description: classified.error } : undefined);
        }
      }
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
    }
  };

  const hasEnteredData = Boolean(
    formData.vehicleNumber ||
      formData.customerName ||
      formData.phoneNumber ||
      formData.vehicleName ||
      formData.location ||
      formData.selectedServices.length > 0 ||
      formData.price
  );

  const currentStaff = getCurrentStaff();
  const targetTodayPath = mode === 'owner' ? '/owner/today' : '/staff/today';

  return (
    <div className="w-full min-h-screen bg-[#F8FAFC] dark:bg-black text-slate-900 dark:text-white flex flex-col transition-colors">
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

      {/* MAIN JOB SHEET FORM - RESPONSIVE NATURAL VERTICAL SCROLL */}
      <main className="flex-1 px-3.5 py-3 sm:px-6 sm:py-4 max-w-lg mx-auto w-full pb-8 space-y-3.5">
        {/* PAGE TITLE & STATUS HEADER */}
        <section className="flex items-center justify-between gap-3 pt-0.5 pb-0.5">
          <div className="flex items-center gap-2 min-w-0">
            {isEditing && (
              <button
                onClick={() => navigate(targetTodayPath)}
                className="p-1 rounded-lg text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-neutral-900 flex items-center justify-center cursor-pointer transition-colors"
                aria-label="Back to today's vehicles"
              >
                <ArrowLeft size={18} />
              </button>
            )}
            <h2 className="text-lg sm:text-xl font-black tracking-tight text-slate-900 dark:text-white leading-none">
              {isEditing ? 'Edit Vehicle Job' : "Today's Job Sheet"}
            </h2>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!isEditing && hasEnteredData && (
              <button
                type="button"
                onClick={handleResetForm}
                className="text-xs font-bold text-slate-700 dark:text-neutral-200 hover:text-rose-600 dark:hover:text-rose-400 bg-white dark:bg-[#121212] border border-slate-300 dark:border-neutral-800 hover:border-rose-300 dark:hover:border-rose-800 px-2.5 py-1 rounded-xl flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs leading-none"
                title="Clear all input fields"
              >
                <RotateCcw size={13} className="text-slate-500 dark:text-neutral-400" />
                <span className="hidden sm:inline">Reset</span>
              </button>
            )}

            {/* MODE BADGE ON RIGHT */}
            <div className="px-2.5 sm:px-3 py-1 rounded-full text-[10px] sm:text-[11px] font-bold tracking-wide uppercase border bg-slate-200/80 dark:bg-neutral-900 text-slate-800 dark:text-neutral-200 border-slate-300 dark:border-neutral-800 shadow-2xs leading-none select-none">
              {mode === 'owner'
                ? 'Owner Mode'
                : currentStaff?.staff_name
                  ? `Staff: ${currentStaff.staff_name.toUpperCase()}`
                  : 'Staff Mode'}
            </div>
          </div>
        </section>

        {/* SUCCESS ALERT */}
        {saveSuccess && (
          <div className="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-300 dark:border-emerald-500/30 flex items-center gap-2 text-xs">
            <CheckCircle2 size={16} className="text-emerald-700 dark:text-emerald-400 shrink-0" />
            <span className="font-bold text-emerald-900 dark:text-emerald-200">
              Job saved as draft ✓ synchronized to cloud
            </span>
          </div>
        )}

        {/* FORM CONTAINER */}
        <form onSubmit={handleSaveDraft} className="space-y-4">
          
          {/* 1. VEHICLE & CUSTOMER DETAILS SECTION (MERGED) */}
          <section className="bg-white dark:bg-[#0A0A0A] rounded-2xl p-4 shadow-sm border border-slate-200 dark:border-neutral-850 space-y-3.5">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-neutral-850 pb-2.5">
              <div className="flex items-center gap-2">
                <span className="w-6 h-6 rounded-md bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-400 flex items-center justify-center text-xs">
                  <Car size={14} />
                </span>
                <span className="text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-white">
                  Vehicle & Customer Details
                </span>
              </div>
              <span className="text-[10px] font-bold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 px-2 py-0.5 rounded-md">
                Required
              </span>
            </div>

            {/* Vehicle Number Input (High-contrast Indian Registration Plate design) */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                Vehicle Number <span className="text-rose-500">*</span>
              </label>
              <div className="relative flex rounded-xl border border-slate-300 dark:border-neutral-800 focus-within:border-slate-900 dark:focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/20 bg-slate-50 dark:bg-[#050505] shadow-xs overflow-hidden transition-all">
                {/* Country / IND Emblem Strip */}
                <div className="w-8 bg-[#002B7F] flex flex-col items-center justify-center py-1 text-white border-r border-blue-900 select-none">
                  <span className="text-[8px] text-amber-300 leading-none mb-0.5">☸</span>
                  <span className="text-[8px] font-black tracking-tighter">IND</span>
                </div>
                <input
                  ref={vehicleNumberInputRef}
                  type="text"
                  inputMode={(() => {
                    const compact = formData.vehicleNumber.replace(/[^A-Z0-9]/gi, '');
                    const len = compact.length;
                    if (len < 2) return 'text';
                    if (len < 4) return 'numeric';
                    const tail = compact.slice(4);
                    if (len < 6 && !/\d/.test(tail)) return 'text';
                    return 'numeric';
                  })()}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  enterKeyHint="next"
                  value={formData.vehicleNumber}
                  onChange={(e) => handleChange('vehicleNumber', e.target.value.toUpperCase())}
                  onKeyDown={(e) => focusNextOnEnter(e, customerNameInputRef)}
                  placeholder=""
                  className="w-full bg-transparent border-none py-2 px-3 text-sm sm:text-base font-mono font-bold tracking-wider uppercase text-slate-950 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-600 focus:ring-0 focus:outline-none"
                  required
                />
              </div>
              {errors.vehicleNumber && (
                <p className="text-[10px] sm:text-[11px] font-semibold text-rose-500 mt-1">
                  {errors.vehicleNumber}
                </p>
              )}
            </div>

            {/* Customer Name Input */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                Customer Name <span className="text-rose-500">*</span>
              </label>
              <div className="relative rounded-xl border border-slate-300 dark:border-neutral-800 bg-white dark:bg-[#121212] shadow-xs focus-within:border-slate-900 dark:focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/20 transition-all">
                <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 pointer-events-none text-slate-700 dark:text-neutral-200">
                  <User size={16} strokeWidth={2.5} />
                </span>
                <input
                  ref={customerNameInputRef}
                  type="text"
                  enterKeyHint="next"
                  value={formData.customerName}
                  onChange={(e) => handleChange('customerName', e.target.value)}
                  onKeyDown={(e) => focusNextOnEnter(e, phoneNumberInputRef)}
                  placeholder=""
                  className="w-full rounded-xl border-none pl-10 pr-3.5 py-2.5 text-sm font-semibold text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-500 focus:ring-0 focus:outline-none bg-transparent"
                  required
                />
              </div>
              {errors.customerName && (
                <p className="text-[10px] sm:text-[11px] font-semibold text-rose-500 mt-1">
                  {errors.customerName}
                </p>
              )}
            </div>

            {/* Phone Number Input */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                Phone Number <span className="text-rose-500">*</span>
              </label>
              <div className="relative flex rounded-xl border border-slate-300 dark:border-neutral-800 bg-white dark:bg-[#121212] shadow-xs focus-within:border-slate-900 dark:focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/20 transition-all overflow-hidden">
                <div className="flex items-center gap-1 px-3 bg-slate-100 dark:bg-neutral-900 border-r border-slate-300 dark:border-neutral-800 text-xs font-bold text-slate-800 dark:text-neutral-200 select-none">
                  <span className="text-sm">🇮🇳</span>
                  <span>+91</span>
                </div>
                <input
                  ref={phoneNumberInputRef}
                  type="tel"
                  enterKeyHint="next"
                  maxLength={10}
                  value={formData.phoneNumber}
                  onChange={(e) => handleChange('phoneNumber', e.target.value)}
                  onKeyDown={(e) => focusNextOnEnter(e, vehicleNameInputRef)}
                  placeholder=""
                  className="w-full border-none py-2.5 px-3.5 text-sm font-semibold tracking-wide text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-500 focus:ring-0 focus:outline-none bg-transparent"
                  required
                />
                <div className="pr-3 flex items-center text-slate-400 dark:text-neutral-400">
                  <Phone size={14} />
                </div>
              </div>
              {errors.phoneNumber && (
                <p className="text-[10px] sm:text-[11px] font-semibold text-rose-500 mt-1">
                  {errors.phoneNumber}
                </p>
              )}
            </div>

            {/* Vehicle Name & Model */}
            <div className="space-y-1.5 pt-0.5">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                VEHICLE NAME & MODEL
              </label>
              <div className="relative">
                <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 pointer-events-none text-slate-400 dark:text-neutral-400">
                  <Search size={14} />
                </span>
                <input
                  ref={vehicleNameInputRef}
                  type="text"
                  enterKeyHint="next"
                  value={formData.vehicleName}
                  onFocus={() => setShowVehicleSuggestions(true)}
                  onBlur={() => setTimeout(() => setShowVehicleSuggestions(false), 150)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setShowVehicleSuggestions(false);
                      return;
                    }
                    focusNextOnEnter(e, locationInputRef, () => setShowVehicleSuggestions(false));
                  }}
                  onChange={(e) => {
                    handleChange('vehicleName', e.target.value);
                    setShowVehicleSuggestions(true);
                  }}
                  placeholder="Search Vehicle (e.g. Nexon, Thar, Creta)..."
                  className="w-full rounded-xl border border-slate-300 dark:border-neutral-800 bg-slate-50 dark:bg-[#121212] pl-9 pr-7 py-2.5 text-xs font-semibold text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-500 focus:bg-white dark:focus:bg-[#121212] focus:border-slate-900 dark:focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:outline-none transition-all"
                />
                {formData.vehicleName && (
                  <button
                    type="button"
                    onClick={() => {
                      handleChange('vehicleName', '');
                      setShowVehicleSuggestions(false);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 p-1 cursor-pointer"
                    aria-label="Clear vehicle search"
                  >
                    <X size={13} />
                  </button>
                )}

                {showVehicleSuggestions && formData.vehicleName.trim() !== '' && (
                  <div className="absolute left-0 right-0 top-full mt-1 z-40 bg-white dark:bg-[#121212] border border-slate-300 dark:border-neutral-800 rounded-xl shadow-2xl max-h-48 overflow-y-auto p-1.5 space-y-1">
                    {searchedModels.length > 0 ? (
                      searchedModels.map((item) => (
                        <button
                          type="button"
                          key={`${item.company}-${item.model}`}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleChange('vehicleName', `${item.company} ${item.model}`);
                            setShowVehicleSuggestions(false);
                          }}
                          className="w-full px-3 py-2 text-left rounded-lg text-xs font-bold text-slate-900 dark:text-white hover:bg-amber-50 dark:hover:bg-neutral-800 flex items-center justify-between cursor-pointer transition-colors"
                        >
                          <span>{item.company} <span className="font-extrabold text-amber-600 dark:text-amber-400">{item.model}</span></span>
                          <span className="text-[10px] text-slate-500 dark:text-neutral-400 uppercase font-semibold">{item.company}</span>
                        </button>
                      ))
                    ) : (
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleChange('vehicleName', formData.vehicleName.trim());
                          setShowVehicleSuggestions(false);
                        }}
                        className="w-full px-3 py-2 text-left rounded-lg text-xs font-bold text-slate-900 dark:text-white hover:bg-amber-50 dark:hover:bg-neutral-800 flex items-center justify-between cursor-pointer transition-colors"
                      >
                        <span>Use &ldquo;{formData.vehicleName.trim()}&rdquo;</span>
                        <span className="text-[10px] text-slate-500 dark:text-neutral-400 uppercase font-semibold">Custom</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Location Input */}
            <div ref={locationDropdownRef} className="space-y-1.5 pt-0.5 relative">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                Location
              </label>
              <div className="relative rounded-xl border border-slate-300 dark:border-neutral-800 bg-white dark:bg-[#121212] shadow-xs focus-within:border-slate-900 dark:focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/20 transition-all">
                <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 pointer-events-none text-slate-400 dark:text-neutral-400">
                  <MapPin size={15} />
                </span>
                <input
                  ref={locationInputRef}
                  type="text"
                  enterKeyHint="next"
                  autoComplete="off"
                  value={formData.location}
                  onFocus={() => setShowLocationSuggestions(true)}
                  onChange={(e) => {
                    handleChange('location', e.target.value);
                    setShowLocationSuggestions(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setShowLocationSuggestions(false);
                      return;
                    }
                    focusNextOnEnter(e, servicePickerBtnRef, () => setShowLocationSuggestions(false));
                  }}
                  placeholder="e.g. Chittoor / Wash Bay 02"
                  className="w-full rounded-xl border-none pl-10 pr-3.5 py-2.5 text-xs font-semibold text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-500 focus:ring-0 focus:outline-none bg-transparent"
                />
              </div>

              {showLocationSuggestions && (
                <div className="absolute left-0 right-0 top-full mt-1.5 z-30 bg-white dark:bg-[#121212] border border-slate-300 dark:border-neutral-800 rounded-xl shadow-lg overflow-hidden divide-y divide-slate-100 dark:divide-neutral-900">
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      handleChange('location', 'Chittoor');
                      setShowLocationSuggestions(false);
                    }}
                    className="w-full px-3.5 py-2.5 text-left text-xs font-bold text-slate-800 dark:text-neutral-200 hover:bg-slate-100 dark:hover:bg-[#1C1C1C] transition-colors cursor-pointer flex items-center justify-between"
                  >
                    <span className="flex items-center gap-2">
                      <MapPin size={13} className="text-slate-400 dark:text-neutral-500 shrink-0" />
                      <span>Chittoor</span>
                    </span>
                    {formData.location.trim().toLowerCase() === 'chittoor' && (
                      <Check size={14} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                    )}
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      handleChange('location', 'Others');
                      setShowLocationSuggestions(false);
                    }}
                    className="w-full px-3.5 py-2.5 text-left text-xs font-bold text-slate-800 dark:text-neutral-200 hover:bg-slate-100 dark:hover:bg-[#1C1C1C] transition-colors cursor-pointer flex items-center justify-between"
                  >
                    <span className="flex items-center gap-2">
                      <MapPin size={13} className="text-slate-400 dark:text-neutral-500 shrink-0" />
                      <span>Others</span>
                    </span>
                    {formData.location.trim().toLowerCase() === 'others' && (
                      <Check size={14} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Primary Package / Service Selection */}
            <div className="space-y-1.5 relative pt-0.5">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                Primary Package / Service <span className="text-rose-500">*</span>
              </label>

              <button
                ref={servicePickerBtnRef}
                type="button"
                onClick={() => setShowDropdownPicker(!showDropdownPicker)}
                className={`w-full min-h-[42px] px-3.5 py-2.5 bg-white dark:bg-[#121212] border ${
                  errors.services ? 'border-rose-500' : 'border-slate-300 dark:border-neutral-800'
                } rounded-xl text-xs sm:text-sm font-bold text-left flex items-center justify-between cursor-pointer shadow-xs focus:ring-2 focus:ring-amber-400/20`}
              >
                <span className="truncate text-slate-900 dark:text-white">
                  {formData.selectedServices.length > 0
                    ? formData.selectedServices[0]
                    : 'Choose a package or service...'}
                </span>
                <ChevronDown size={15} className="text-slate-400 shrink-0 ml-1" />
              </button>

              {/* BACKDROP TO DISMISS DROPDOWN */}
              {showDropdownPicker && (
                <div
                  className="fixed inset-0 z-30 bg-transparent"
                  onClick={() => setShowDropdownPicker(false)}
                />
              )}

              {/* SERVICES POPUP MENU: SHOWS ONLY SECTION NAMES */}
              {showDropdownPicker && (
                <div className="absolute left-0 right-0 top-full mt-1.5 z-40 bg-white dark:bg-[#0F0F0F] border border-slate-300 dark:border-neutral-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-64">
                  <div className="p-2 border-b border-slate-200 dark:border-neutral-800 bg-slate-50 dark:bg-[#141414] flex items-center gap-2">
                    <div className="relative flex-1 flex items-center">
                      <Search size={14} className="absolute left-3 text-slate-400" />
                      <input
                        type="text"
                        value={serviceSearchQuery}
                        onChange={(e) => setServiceSearchQuery(e.target.value)}
                        placeholder="Search packages..."
                        className="w-full min-h-[36px] pl-9 pr-7 bg-white dark:bg-[#1E1E1E] border border-slate-300 dark:border-neutral-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
                      />
                      {serviceSearchQuery && (
                        <button
                          type="button"
                          onClick={() => setServiceSearchQuery('')}
                          className="absolute right-2 text-slate-400 hover:text-slate-700 p-1"
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowDropdownPicker(false)}
                      className="px-3 min-h-[36px] bg-slate-950 dark:bg-amber-400 text-white dark:text-black text-xs font-bold rounded-xl cursor-pointer shrink-0"
                    >
                      Done
                    </button>
                  </div>

                  <div className="p-1.5 space-y-0.5 overflow-y-auto max-h-48">
                    {filteredPackageSections.length > 0 ? (
                      filteredPackageSections.map((sectionName) => {
                        const isSelected =
                          formData.selectedServices.length > 0 &&
                          formData.selectedServices[0].toLowerCase() === sectionName.toLowerCase();
                        return (
                          <button
                            type="button"
                            key={sectionName}
                            onClick={() => handleSelectPackageSection(sectionName)}
                            className={`w-full px-3 py-2.5 rounded-xl text-xs font-bold flex items-center justify-between text-left transition-colors cursor-pointer ${
                              isSelected
                                ? 'bg-amber-400 text-slate-950 font-black shadow-xs'
                                : 'text-slate-900 dark:text-white hover:bg-slate-100 dark:hover:bg-neutral-800'
                            }`}
                          >
                            <span className="truncate">{sectionName}</span>
                            {isSelected && <Check size={15} className="text-slate-950 shrink-0 ml-1" />}
                          </button>
                        );
                      })
                    ) : (
                      <div className="py-4 px-3 text-center text-xs text-slate-500 dark:text-neutral-400 font-medium">
                        No packages or services available.
                      </div>
                    )}
                  </div>
                </div>
              )}

              {errors.services && (
                <p className="text-[10px] sm:text-[11px] font-semibold text-rose-500 mt-1">
                  {errors.services}
                </p>
              )}
            </div>

            {/* Quick Service Chips (Fast Selection of Sections from Supabase) */}
            {packageSections.length > 0 && (
              <div className="space-y-1.5">
                <span className="block text-[11px] font-bold text-slate-700 dark:text-neutral-300">
                  Quick Service Chips:
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {packageSections.map((secName) => {
                    const primaryService = formData.selectedServices.length > 0 ? formData.selectedServices[0] : '';
                    const isSelected = primaryService.toLowerCase() === secName.toLowerCase();
                    return (
                      <button
                        key={secName}
                        type="button"
                        onClick={() => handleToggleService(secName)}
                        className={`text-[11px] px-2.5 py-1 rounded-lg border transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-amber-400 text-slate-950 border-amber-500 font-black shadow-xs'
                            : 'bg-slate-100 dark:bg-[#141414] text-slate-800 dark:text-neutral-200 hover:bg-slate-200 dark:hover:bg-neutral-800 border-slate-300 dark:border-neutral-800 font-bold'
                        }`}
                      >
                        {isSelected ? `✓ ${secName}` : `+ ${secName}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Selected Service Pills */}
            {formData.selectedServices.length > 0 && (() => {
              const primaryService = formData.selectedServices[0];
              if (!primaryService) return null;
              return (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <span
                    key={primaryService}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-amber-50 dark:bg-amber-500/15 border border-amber-300 dark:border-amber-500/30 rounded-lg text-[11px] font-bold text-amber-950 dark:text-amber-300 shadow-2xs"
                  >
                    <Check size={12} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>{primaryService}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveService(primaryService)}
                      className="text-amber-800 dark:text-amber-400 hover:text-rose-500 dark:hover:text-rose-400 p-0.5 cursor-pointer ml-0.5"
                    >
                      <X size={12} />
                    </button>
                  </span>
                </div>
              );
            })()}

            {/* Description Field */}
            <div className="space-y-1.5 pt-1">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                DESCRIPTION
              </label>
              <textarea
                ref={descriptionInputRef}
                enterKeyHint="next"
                value={formData.description}
                onChange={(e) => {
                  isDescriptionManualRef.current = true;
                  handleChange('description', e.target.value);
                }}
                onKeyDown={(e) => focusNextOnEnter(e, priceInputRef)}
                placeholder="Enter description here..."
                rows={1}
                className="description-textarea w-full h-[52px] min-h-[52px] rounded-xl border border-slate-300 dark:border-neutral-800 bg-white dark:bg-[#121212] px-3.5 py-2.5 text-xs sm:text-sm font-bold text-red-600 dark:text-red-500 placeholder:text-red-500 placeholder:font-normal dark:placeholder:text-red-400/80 dark:placeholder:font-normal focus:border-slate-900 dark:focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 focus:outline-none transition-all shadow-xs resize-y"
              />
            </div>

            {/* Price & Currency Input */}
            <div className="space-y-1.5 pt-1">
              <label className="block text-xs font-bold text-slate-800 dark:text-neutral-200 uppercase tracking-wide">
                Total Amount (INR) <span className="text-rose-500">*</span>
              </label>
              <div className="relative flex rounded-xl border border-slate-300 dark:border-neutral-800 bg-white dark:bg-[#121212] shadow-xs focus-within:border-slate-900 dark:focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/20 transition-all overflow-hidden">
                <span className="inline-flex items-center px-4 bg-slate-100 dark:bg-[#181818] border-r border-slate-300 dark:border-neutral-800 text-slate-900 dark:text-amber-400 font-black text-base">
                  ₹
                </span>
                <input
                  ref={priceInputRef}
                  type="number"
                  value={formData.price}
                  onChange={(e) => handleChange('price', e.target.value)}
                  onWheel={(e) => (e.target as HTMLElement).blur()}
                  placeholder="0.00"
                  className="w-full border-none py-3 px-3.5 text-base font-black font-mono text-slate-950 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-500 focus:ring-0 focus:outline-none bg-transparent [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  required
                />
                <div className="pr-3.5 flex items-center text-xs font-bold text-emerald-800 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-500/15 my-1.5 mr-2 px-2 rounded-lg border border-emerald-200 dark:border-emerald-500/30">
                  <span>INC. TAX</span>
                </div>
              </div>
              {errors.price && (
                <p className="text-[10px] sm:text-[11px] font-semibold text-rose-500 mt-1">
                  {errors.price}
                </p>
              )}
            </div>
          </section>

          {/* 4. QUICK TRIGGERS & UPDATES */}
          <section className="space-y-2.5 pt-1.5" data-purpose="status-and-messaging-actions">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-black text-slate-900 dark:text-amber-400 uppercase tracking-wider flex items-center gap-1.5">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                </span>
                Quick Triggers & Instant Updates
              </span>
              <span className="text-[10px] font-bold text-slate-600 dark:text-neutral-400 uppercase tracking-tight bg-slate-200/80 dark:bg-neutral-900 px-2 py-0.5 rounded-md border border-slate-300/80 dark:border-neutral-800">
                1-Tap Actions
              </span>
            </div>

            {/* 2x2 High-Impact Bold Action Buttons */}
            <div className="grid grid-cols-2 gap-3">
              {/* Action 1: Vehicle Received */}
              <button
                type="button"
                onClick={handleVehicleReceived}
                className="relative overflow-hidden flex items-center gap-2.5 p-3 rounded-2xl text-white shadow-lg transition-all active:scale-[0.96] group border-2 border-[#34D399] bg-[#059669] hover:bg-[#047857] text-left cursor-pointer"
                title="Send Vehicle Received WhatsApp Alert"
              >
                <div className="w-10 h-10 rounded-xl bg-white/25 flex items-center justify-center shrink-0 group-hover:scale-110 transition-transform shadow-sm">
                  <CheckCircle2 size={22} className="text-white drop-shadow-md" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className="block text-xs sm:text-sm font-black tracking-wide uppercase leading-tight truncate text-white">
                    Received
                  </span>
                  <span className="block text-[10px] font-black text-emerald-100 uppercase tracking-tight mt-0.5">
                    WhatsApp Alert
                  </span>
                </div>
              </button>

              {/* Action 2: Vehicle Ready */}
              <button
                type="button"
                onClick={handleVehicleReady}
                className="relative overflow-hidden flex items-center gap-2.5 p-3 rounded-2xl text-white shadow-lg transition-all active:scale-[0.96] group border-2 border-[#34D399] bg-[#059669] hover:bg-[#047857] text-left cursor-pointer"
                title="Send Vehicle Ready WhatsApp Alert"
              >
                <div className="w-10 h-10 rounded-xl bg-white/25 flex items-center justify-center shrink-0 group-hover:scale-110 transition-transform shadow-sm text-xl">
                  🚗
                </div>
                <div className="min-w-0 flex-1">
                  <span className="block text-xs sm:text-sm font-black tracking-wide uppercase leading-tight truncate text-white">
                    Ready
                  </span>
                  <span className="block text-[10px] font-black text-emerald-100 uppercase tracking-tight mt-0.5">
                    Customer Alert
                  </span>
                </div>
              </button>

              {/* Action 3: Text SMS */}
              <button
                type="button"
                onClick={handleTextMessage}
                className="relative overflow-hidden flex items-center gap-2.5 p-3 rounded-2xl text-white shadow-lg transition-all active:scale-[0.96] group border-2 border-[#60A5FA] bg-[#2563EB] hover:bg-[#1D4ED8] text-left cursor-pointer"
                title="Send SMS Text Message"
              >
                <div className="w-10 h-10 rounded-xl bg-white/25 flex items-center justify-center shrink-0 group-hover:scale-110 transition-transform shadow-sm">
                  <SmsIcon className="w-6 h-6 text-white drop-shadow-md" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className="block text-xs sm:text-sm font-black tracking-wide uppercase leading-tight truncate text-white">
                    Text SMS
                  </span>
                  <span className="block text-[10px] font-black text-blue-100 uppercase tracking-tight mt-0.5">
                    Direct Message
                  </span>
                </div>
              </button>

              {/* Action 4: Payment Received */}
              <button
                type="button"
                onClick={handleBillWhatsApp}
                disabled={isSending}
                className={`relative overflow-hidden flex items-center gap-2.5 p-3 rounded-2xl text-white shadow-lg transition-all border-2 border-[#86EFAC] text-left ${
                  isSending
                    ? 'bg-[#1EBE5D] opacity-75 cursor-not-allowed'
                    : 'bg-[#25D366] hover:bg-[#1EBE5D] active:scale-[0.96] group cursor-pointer'
                }`}
                title="Send Payment Received on WhatsApp"
              >
                <div className={`w-10 h-10 rounded-xl bg-white/25 flex items-center justify-center shrink-0 shadow-sm ${!isSending ? 'group-hover:scale-110 transition-transform' : ''}`}>
                  <WhatsAppIcon className="w-6 h-6 text-white drop-shadow-md" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className="block text-xs sm:text-sm font-black tracking-wide uppercase leading-tight truncate text-white">
                    {isSending ? 'Sending...' : 'Payment Received'}
                  </span>
                  <span className="block text-[10px] font-black text-emerald-100 uppercase tracking-tight mt-0.5">
                    {getSendPdfWithMessage() ? 'PDF Tax Invoice' : 'WhatsApp Message'}
                  </span>
                </div>
              </button>
            </div>
          </section>

          {/* 5. PRIMARY SAVE ACTION BUTTON */}
          <div className="pt-2 pb-2">
            <button
              type="submit"
              className="w-full flex items-center justify-center gap-2.5 py-4 px-6 rounded-2xl bg-slate-950 hover:bg-black dark:bg-amber-400 dark:hover:bg-amber-300 text-white dark:text-black font-black text-sm tracking-wide shadow-lg active:scale-[0.99] transition-all border border-slate-800 dark:border-amber-300 cursor-pointer"
            >
              <Save size={18} className="text-amber-400 dark:text-black" />
              <span>{isEditing ? 'UPDATE JOB SHEET' : 'SAVE DRAFT & CREATE JOB'}</span>
            </button>
          </div>
        </form>
      </main>

      {/* SUCCESS MODAL POPUP */}
      {showSuccessPopup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={() => setShowSuccessPopup(false)}
          />
          <div className="relative z-10 w-full max-w-xs bg-white dark:bg-[#0A0A0A] rounded-2xl border border-slate-200 dark:border-[#1F1F1F] shadow-2xl p-5 text-center animate-scale-up transition-colors">
            <div className="w-10 h-10 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800/60 rounded-full flex items-center justify-center text-emerald-600 dark:text-emerald-400 mx-auto mb-2">
              <CheckCircle2 size={24} />
            </div>
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white tracking-tight">
              {isEditing ? 'Job Updated Successfully!' : 'Job Saved Successfully!'}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-neutral-400 mt-1">
              Vehicle <span className="font-bold text-slate-900 dark:text-white">{savedVehNum}</span> has been saved to Today&apos;s Vehicles list.
            </p>

            <div className="mt-4 space-y-1.5">
              <button
                type="button"
                onClick={() => {
                  setShowSuccessPopup(false);
                  navigate(targetTodayPath);
                }}
                className="w-full h-9 bg-slate-950 dark:bg-white text-white dark:text-black font-bold rounded-xl text-[11px] uppercase tracking-wider hover:bg-slate-800 dark:hover:bg-neutral-200 active:scale-[0.99] transition-all cursor-pointer"
              >
                Go to Today&apos;s Vehicles List →
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSuccessPopup(false);
                  handleResetForm();
                  if (isEditing) {
                    navigate(mode === 'owner' ? '/owner' : '/staff');
                  }
                }}
                className="w-full h-9 bg-white dark:bg-[#121212] border border-slate-200 dark:border-[#262626] text-slate-900 dark:text-white font-bold rounded-xl text-[11px] uppercase tracking-wider hover:bg-slate-100 dark:hover:bg-[#1A1A1A] transition-all cursor-pointer"
              >
                + Add Another Vehicle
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
    </div>
  );
};




