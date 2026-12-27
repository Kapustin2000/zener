/** Normalize diagnostic text to one trimmed line and cap its length. */
export function boundedOneLine(raw: string, max: number): string {
  const oneLine = raw.replace(/[\r\n]+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : oneLine.slice(0, max);
}
