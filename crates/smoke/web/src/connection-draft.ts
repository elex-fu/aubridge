import { parseProfile, toDraft, toProfile, type ProtectionDraft } from "./ProtectionProfile";

export type ManualConnectionDraft = {
  id: string;
  name: string;
  protection: ProtectionDraft;
  section: number;
};

const prefix = "aubridge.manualConnection.v1:";
const safeName = (value: unknown): value is string => typeof value === "string" && value.length <= 80 &&
  !/[\p{Cc}\p{Cf}]|abk1_|(?:^|[^\p{L}0-9])sk-|bearer\s|:\/\//iu.test(value);

export function manualDraftKey(endpoint: string) {
  return prefix + endpoint.replace(/\/v1\/?$/, "").replace(/\/$/, "");
}

export function serializeManualDraft(draft: ManualConnectionDraft): string | null {
  const profile = toProfile(draft.protection);
  if (!profile || !parseProfile(JSON.stringify(profile)) || !safeName(draft.name) ||
      !/^[a-z\d-]{1,80}$/i.test(draft.id) || !Number.isInteger(draft.section) || draft.section < 0 || draft.section > 3) return null;
  // Copy an explicit allowlist. Credentials and transient editor state never enter storage.
  return JSON.stringify({ version: 1, id: draft.id, name: draft.name, profile, section: draft.section });
}

export function parseManualDraft(raw: string): ManualConnectionDraft | null {
  if (raw.length > 100_000) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || value.version !== 1 || typeof value.id !== "string" || !/^[a-z\d-]{1,80}$/i.test(value.id) ||
        !safeName(value.name) || !Number.isInteger(value.section) || value.section < 0 || value.section > 3) return null;
    const profile = parseProfile(JSON.stringify(value.profile));
    return profile ? { id: value.id, name: value.name, protection: toDraft(profile), section: value.section } : null;
  } catch { return null; }
}

export function readManualDraft(endpoint: string, previousEndpoint?: string): ManualConnectionDraft | null {
  try {
    const raw = localStorage.getItem(manualDraftKey(endpoint));
    if (raw !== null) return parseManualDraft(raw);
    if (!previousEndpoint) return null;
    const previous = localStorage.getItem(manualDraftKey(previousEndpoint));
    const draft = previous && parseManualDraft(previous);
    if (!draft) return null;
    localStorage.setItem(manualDraftKey(endpoint), serializeManualDraft(draft)!);
    localStorage.removeItem(manualDraftKey(previousEndpoint));
    return draft;
  } catch { return null; }
}

export function writeManualDraft(endpoint: string, draft: ManualConnectionDraft | null): boolean {
  if (!endpoint) return false;
  try {
    if (!draft) localStorage.removeItem(manualDraftKey(endpoint));
    else {
      const serialized = serializeManualDraft(draft);
      if (!serialized) return false;
      localStorage.setItem(manualDraftKey(endpoint), serialized);
    }
    return true;
  } catch { return false; }
}
