import { ALLOWED_EXTERNAL_SCHEMES } from '../../vendor/vault/rules.cjs';

const encode = (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;

/** An address the grammar reads back whole: it ends one at the first `)`, and at the end of the line. */
export function savedAddress(href: string): string {
  return href.replace(/[)\r\n]/g, encode);
}

/**
 * What somebody typed as a link's address, as it is saved, or undefined when the panel would not open it. An address
 * with no scheme gets https, or mailto.
 */
export function linkAddress(typed: string): string | undefined {
  const text = typed.trim();
  const mail = /^[^\s/:@]+@[^\s/:@]+\.[^\s/:@]+$/.test(text);
  const withScheme = mail ? `mailto:${text}` : /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (!ALLOWED_EXTERNAL_SCHEMES.has(url.protocol)) return undefined;
  // A single word is a slip, not a site; `localhost` is one.
  if (withScheme !== text && !mail && !/[^.]\.[^.]/.test(url.hostname) && url.hostname !== 'localhost') return undefined;
  return savedAddress(withScheme.replace(/\s/g, encode));
}
