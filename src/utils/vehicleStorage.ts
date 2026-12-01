import { supabase, isSupabaseConfigured } from '../config/supabaseClient';
import { isOwnerAuthenticated } from '../config/authConfig';
import { INDIAN_VEHICLE_BRANDS } from '../data/indianVehicles';

export interface CustomVehicle {
  id: string;
  company: string;
  model: string;
}

export const CUSTOM_VEHICLES_STORAGE_KEY = 'go-grand-custom-vehicles';
const CUSTOM_VEHICLES_SETTINGS_KEY = 'custom_vehicles';

export function getCustomVehicles(): CustomVehicle[] {
  try {
    const raw = localStorage.getItem(CUSTOM_VEHICLES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (v) => v && typeof v.company === 'string' && typeof v.model === 'string'
        );
      }
    }
  } catch (e) {
    console.error('Failed to parse cached custom vehicles:', e);
  }
  return [];
}

export function saveCustomVehicles(vehicles: CustomVehicle[]): void {
  try {
    localStorage.setItem(CUSTOM_VEHICLES_STORAGE_KEY, JSON.stringify(vehicles));
  } catch (e) {
    console.error('Failed to save custom vehicles to localStorage:', e);
  }
}

let pendingVehicleSync: Promise<CustomVehicle[]> | null = null;

export async function syncCustomVehiclesFromSupabase(): Promise<CustomVehicle[]> {
  if (pendingVehicleSync) return pendingVehicleSync;

  pendingVehicleSync = (async () => {
    if (isSupabaseConfigured() && supabase) {
      try {
        const { data, error } = await supabase
          .from('app_settings')
          .select('value')
          .eq('key', CUSTOM_VEHICLES_SETTINGS_KEY)
          .maybeSingle();

        if (!error && data?.value && Array.isArray(data.value.vehicles)) {
          const synced: CustomVehicle[] = data.value.vehicles
            .filter((v: any) => v && typeof v.company === 'string' && typeof v.model === 'string')
            .map((v: any) => ({
              id: String(v.id || `veh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
              company: v.company.trim(),
              model: v.model.trim(),
            }));
          saveCustomVehicles(synced);
          return synced;
        }
      } catch (err) {
        console.warn('Failed to sync custom vehicles from Supabase:', err);
      }
    }
    return getCustomVehicles();
  })();

  try {
    return await pendingVehicleSync;
  } finally {
    pendingVehicleSync = null;
  }
}

async function persistVehiclesToSupabase(vehicles: CustomVehicle[]): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;
  const { error } = await supabase
    .from('app_settings')
    .upsert({
      key: CUSTOM_VEHICLES_SETTINGS_KEY,
      value: { vehicles },
      updated_at: new Date().toISOString(),
    });
  if (error) {
    throw new Error(`Supabase sync failed: ${error.message}`);
  }
}

function normalizeText(value: string): string {
  return (value || '').trim().replace(/\s+/g, ' ');
}

function normalizeVehicleKey(company: string, model: string): string {
  const c = normalizeText(company).toLowerCase();
  let m = normalizeText(model).toLowerCase();
  if (c && m.startsWith(`${c} `)) {
    m = m.slice(c.length + 1).trim();
  }
  return `${c}::${m}`.replace(/[^a-z0-9:]/g, '');
}

function buildExistingVehicleKeySet(customVehicles: CustomVehicle[]): Set<string> {
  const keys = new Set<string>();
  for (const brand of INDIAN_VEHICLE_BRANDS) {
    if (brand.company === 'Other') continue;
    for (const model of brand.models) {
      keys.add(normalizeVehicleKey(brand.company, model));
    }
  }
  for (const v of customVehicles) {
    keys.add(normalizeVehicleKey(v.company, v.model));
  }
  return keys;
}

export async function addCustomVehicle(company: string, model: string): Promise<CustomVehicle> {
  if (!isOwnerAuthenticated()) {
    throw new Error('Unauthorized: Only the Owner can add vehicles.');
  }

  const cleanCompany = normalizeText(company);
  const cleanModel = normalizeText(model);
  if (!cleanCompany || !cleanModel) {
    throw new Error('Company and model name are required.');
  }

  const current = await syncCustomVehiclesFromSupabase();
  const seen = buildExistingVehicleKeySet(current);
  if (seen.has(normalizeVehicleKey(cleanCompany, cleanModel))) {
    throw new Error(`"${cleanCompany} ${cleanModel}" already exists.`);
  }

  const newVehicle: CustomVehicle = {
    id: `veh_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    company: cleanCompany,
    model: cleanModel,
  };

  const updated = [...current, newVehicle];
  saveCustomVehicles(updated);
  await persistVehiclesToSupabase(updated).catch((err) =>
    console.warn('Could not persist custom vehicle to Supabase:', err)
  );
  return newVehicle;
}

export async function addCustomVehiclesBulk(
  entries: { company: string; model: string }[]
): Promise<{ addedCount: number; skippedCount: number }> {
  if (!isOwnerAuthenticated()) {
    throw new Error('Unauthorized: Only the Owner can import vehicles.');
  }

  const current = await syncCustomVehiclesFromSupabase();
  const seen = buildExistingVehicleKeySet(current);

  const toAdd: CustomVehicle[] = [];
  let skippedCount = 0;

  for (const entry of entries) {
    const cleanCompany = normalizeText(entry.company);
    const cleanModel = normalizeText(entry.model);
    if (!cleanCompany || !cleanModel) {
      skippedCount++;
      continue;
    }
    const key = normalizeVehicleKey(cleanCompany, cleanModel);
    if (seen.has(key)) {
      skippedCount++;
      continue;
    }
    seen.add(key);
    toAdd.push({
      id: `veh_${Date.now()}_${Math.random().toString(36).substring(2, 7)}_${toAdd.length}`,
      company: cleanCompany,
      model: cleanModel,
    });
  }

  if (toAdd.length > 0) {
    const updated = [...current, ...toAdd];
    saveCustomVehicles(updated);
    await persistVehiclesToSupabase(updated).catch((err) =>
      console.warn('Could not persist imported vehicles to Supabase:', err)
    );
  }

  return { addedCount: toAdd.length, skippedCount };
}

export async function updateCustomVehicle(
  id: string,
  company: string,
  model: string
): Promise<CustomVehicle[]> {
  if (!isOwnerAuthenticated()) {
    throw new Error('Unauthorized: Only the Owner can update vehicles.');
  }

  const cleanCompany = company.trim();
  const cleanModel = model.trim();
  if (!cleanCompany || !cleanModel) {
    throw new Error('Company and model name are required.');
  }

  const current = await syncCustomVehiclesFromSupabase();
  const updated = current.map((v) =>
    v.id === id ? { ...v, company: cleanCompany, model: cleanModel } : v
  );
  saveCustomVehicles(updated);
  await persistVehiclesToSupabase(updated).catch((err) =>
    console.warn('Could not update custom vehicle in Supabase:', err)
  );
  return updated;
}

export async function deleteCustomVehiclesBulk(ids: string[]): Promise<CustomVehicle[]> {
  if (!isOwnerAuthenticated()) {
    throw new Error('Unauthorized: Only the Owner can delete vehicles.');
  }

  const idSet = new Set(ids);
  if (idSet.size === 0) {
    return syncCustomVehiclesFromSupabase();
  }

  const current = await syncCustomVehiclesFromSupabase();
  const updated = current.filter((v) => !idSet.has(v.id));
  saveCustomVehicles(updated);
  await persistVehiclesToSupabase(updated).catch((err) =>
    console.warn('Could not delete custom vehicles in Supabase:', err)
  );
  return updated;
}

export async function deleteCustomVehicle(id: string): Promise<CustomVehicle[]> {
  return deleteCustomVehiclesBulk([id]);
}
