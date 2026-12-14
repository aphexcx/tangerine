const BLOCK = /<caller_earlier_words_json>\\n(.*?)\\n<\/caller_earlier_words_json>/g;

export function callerWordsIn(serialized: string): string[] {
  return [...serialized.matchAll(BLOCK)].flatMap(
    (match) => JSON.parse(JSON.parse(`"${match[1] ?? ""}"`)) as string[],
  );
}

export function withoutCallerWords(serialized: string): string {
  return serialized.replace(BLOCK, "");
}
