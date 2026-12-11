/**
 * Tennis Player Name Sanitization and Matching Engine
 * Strips tournament artifacts, seed numbers, "Will ... win" questions, and ensures
 * clean, properly-capitalized player names across every card and visual.
 */

export function cleanPlayerName(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();

  // Strip question format: "Will Novak Djokovic win vs Carlos Alcaraz?" -> "Novak Djokovic"
  const willMatch = s.match(/^will\s+(.+?)\s+(?:win|defeat|beat|prevail|advance)(?:\s+(?:vs\.?|against|over)\s+(.+?))?\??$/i);
  if (willMatch && willMatch[1]) {
    s = willMatch[1];
  }

  // Strip trailing "vs ...", "against ...", "v ...", "to win ...", "winner"
  s = s.replace(/\s+(?:vs\.?|against|v\.)\s+.*$/i, '');
  s = s.replace(/\s+(?:to\s+win|winner|match\s+winner|champion).*$/i, '');

  // Strip parentheses and brackets: (1), [2], (WC), (Q), (LL), (SR), (Alt)
  s = s.replace(/\[\d+\]|\(\d+\)|\((?:wc|q|ll|sr|ret|def|alt)\)/gi, '');

  // Strip "Yes", "No" tokens if trailing
  s = s.replace(/\s+(?:yes|no)$/i, '');

  // Strip superfluous punctuation
  s = s.replace(/[?*#]/g, '').trim();

  // Normalize multiple spaces
  s = s.replace(/\s+/g, ' ');

  // Title case each word if all upper or all lower
  if (s === s.toUpperCase() || s === s.toLowerCase()) {
    s = s
      .split(' ')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(' ');
  }

  return s.trim();
}

export function normalizeTennisName(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tennisNamesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizeTennisName(cleanPlayerName(a));
  const nb = normalizeTennisName(cleanPlayerName(b));
  if (!na || !nb) return false;
  if (na === nb) return true;

  const pa = na.split(' ');
  const pb = nb.split(' ');
  if (pa.length >= 2 && pb.length >= 2) {
    // Check last name match + first initial match
    if (pa[pa.length - 1] === pb[pb.length - 1] && pa[0][0] === pb[0][0]) {
      return true;
    }
    // Live feeds write "Kumstat J." (last name first, then an initial) while
    // the board writes "Jan Kumstat". Both orders must match.
    if (pa[0] === pb[pb.length - 1] && pa[1][0] === pb[0][0]) return true;
    if (pb[0] === pa[pa.length - 1] && pb[1][0] === pa[0][0]) return true;
  }

  // Check substring contains for single name or prefix
  if (pa.length === 1 && pb.includes(pa[0])) return true;
  if (pb.length === 1 && pa.includes(pb[0])) return true;

  return false;
}

/**
 * Returns formatted short name, e.g. "C. Alcaraz" or "Alcaraz"
 */
export function formatPlayerShortName(fullName: string): string {
  const clean = cleanPlayerName(fullName);
  const parts = clean.split(' ');
  if (parts.length <= 1) return clean;
  return `${parts[0][0]}. ${parts.slice(1).join(' ')}`;
}
