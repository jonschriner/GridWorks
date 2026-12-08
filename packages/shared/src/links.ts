/** Hyperlinks in cells. Only web, mail and in-app addresses are ever followed, never script or data URLs. */

/** Row id, then column id, to the address. */
export type CellLinks = Record<string, Record<string, string>>;

export const MAX_LINK_LENGTH = 2000;

const INTERNAL = /^\/(sheets|reports|dashboards)\/[\w-]+(\?[\w=&%.\-]*)?$/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const BARE_HOST = /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i;

export type LinkResult = { ok: true; url: string } | { ok: false; error: string };

/** Clean up an address typed by a person: adds https:// to a bare site and mailto: to an email address. */
export function normalizeLink(input: unknown): LinkResult {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) return { ok: false, error: 'Enter a link address.' };
  if (text.length > MAX_LINK_LENGTH) return { ok: false, error: `Links can be at most ${MAX_LINK_LENGTH} characters.` };
  if (INTERNAL.test(text)) return { ok: true, url: text };
  let candidate = text;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    if (EMAIL.test(candidate)) candidate = `mailto:${candidate}`;
    else if (BARE_HOST.test(candidate)) candidate = `https://${candidate}`;
    else return { ok: false, error: 'Links must start with http://, https:// or mailto:.' };
  }
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return { ok: false, error: 'That is not a valid link.' };
  }
  if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return { ok: false, error: 'Links must start with http://, https:// or mailto:.' };
  if (u.protocol !== 'mailto:' && !u.hostname) return { ok: false, error: 'That is not a valid link.' };
  return { ok: true, url: candidate };
}

/** Text that is itself an address is shown as a link without anyone setting one. */
export function linkInText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (!/^(https?:\/\/|mailto:)\S+$/i.test(t)) return null;
  const r = normalizeLink(t);
  return r.ok ? r.url : null;
}
