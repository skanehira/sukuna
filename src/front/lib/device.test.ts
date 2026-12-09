import { expect, it } from "vite-plus/test";
import { usesPhoneScreen } from "./device";

const pointer = (coarse: boolean) => ({
  matchMedia: (query: string) => ({ matches: coarse && query === "(pointer: coarse)" }),
});

it.each([
  { label: "主のポインタが粗い端末", coarse: true, phone: true },
  { label: "主のポインタが細かい端末", coarse: false, phone: false },
])("$label のときにスマホの画面を出すかを決める", ({ coarse, phone }) => {
  expect(usesPhoneScreen(pointer(coarse))).toBe(phone);
});
