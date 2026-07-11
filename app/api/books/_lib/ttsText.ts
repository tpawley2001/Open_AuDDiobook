// Kokoro's G2P spells out ALL-CAPS tokens it can't find in its lexicon
// letter-by-letter (initialism fallback), so shouted dialogue and System
// messages ("MONGO IS APPALLED") get randomly spelled instead of read.
// Lowercase pronounceable all-caps words before synth so they're always
// READ; leave true initialisms (vowel-less or known) to be spelled.
// Display text is untouched — this runs only on the string sent to Kokoro.

const KEEP_SPELLED = new Set([
  'USA', 'CIA', 'FBI', 'CEO', 'POV', 'VIP', 'AOE', 'EXP', 'USD', 'MIA',
  'DOA', 'IOU', 'EMT', 'ETA', 'AKA', 'API', 'USB', 'URL', 'EULA', 'AWOL',
]);
// two-letter all-caps are usually initialisms (AI, XP, HP, TV) — only read
// these as words
const TWO_LETTER_WORDS = new Set([
  'NO', 'GO', 'UP', 'OH', 'AH', 'OW', 'HA', 'HI', 'HO', 'SO', 'WE', 'HE',
  'ME', 'MY', 'IS', 'IN', 'ON', 'AT', 'TO', 'DO', 'BE', 'BY', 'OF', 'OR',
  'AN', 'AS', 'IF', 'IT', 'AM',
]);

export function ttsNormalizeCaps(text: string): string {
  return text.replace(/\b[A-Z][A-Z']*[A-Z]\b/g, (w) => {
    const bare = w.replace(/'/g, '');
    if (KEEP_SPELLED.has(bare)) return w;
    if (bare.length === 2) return TWO_LETTER_WORDS.has(bare) ? w.toLowerCase() : w;
    // pronounceable = has a vowel; vowel-less (NPC, DPS, WTF) stay spelled
    return /[AEIOUY]/.test(bare) ? w.toLowerCase() : w;
  });
}
