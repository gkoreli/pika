export const shorten = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text);
