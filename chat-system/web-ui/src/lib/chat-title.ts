/** Match Application Services' title rules and count Unicode code points. */
export function normalizeChatTitle(value: string): string {
  // Python's str.split also treats U+001C through U+001F as whitespace.
  // eslint-disable-next-line no-control-regex
  const title = value.split(/[\p{White_Space}\u001c-\u001f]+/u).filter(Boolean).join(' ');
  if (!title) throw new Error('Enter a chat title.');
  if (title.includes('\0')) throw new Error('Chat titles cannot contain null characters.');
  if (/\p{Surrogate}/u.test(title)) throw new Error('Enter a valid chat title.');
  if ([...title].length > 255) throw new Error('Use 255 characters or fewer.');
  return title;
}
