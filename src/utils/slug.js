/** URL-safe slug from a title or name: "Pixel Forge & Co" → "pixel-forge-co". */
export function slugify(input, { maxLength = 80 } = {}) {
  return String(input)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength);
}
