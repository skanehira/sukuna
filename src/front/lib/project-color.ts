const palette = [
  "#0e7490",
  "#7c3aed",
  "#8a5a2b",
  "#c2410c",
  "#4d7c0f",
  "#be185d",
  "#1d4ed8",
  "#57534e",
];

export function projectColor(order: number): string {
  return palette[order % palette.length]!;
}
