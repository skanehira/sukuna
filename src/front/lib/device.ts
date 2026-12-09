export type PointerMedia = { matchMedia(query: string): { matches: boolean } };

export function usesPhoneScreen(media: PointerMedia): boolean {
  return media.matchMedia("(pointer: coarse)").matches;
}
