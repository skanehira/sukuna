import type { RecapError } from "../domain/ports";
export const notFound: RecapError = {
  code: "not_found",
  message: "会話が見つかりません。会話を開き直してください。",
};
