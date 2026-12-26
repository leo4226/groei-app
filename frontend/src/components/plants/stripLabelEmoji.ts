/**
 * The category/type/form i18n labels carry a leading emoji (e.g. "🪴 Potted").
 * The tiny uppercase metadata chips on a plant card render text only, so strip
 * the leading non-letter characters and keep just the localized word.
 */
export const stripLabelEmoji = (label: string): string => label.replace(/^[^\p{L}]+/u, '').trim() || label
