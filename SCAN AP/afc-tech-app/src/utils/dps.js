/** Parse a FilterInfo DPS input. Blank / junk is null — never 0. */
export function parseDpsInput(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
