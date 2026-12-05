export type RecapError = {
  code: "invalid_input" | "not_found" | "internal";
  message: string;
};
