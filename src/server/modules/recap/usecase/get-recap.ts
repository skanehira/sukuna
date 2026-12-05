import { err, ok } from "neverthrow";
import type { RecapDependencies } from "../domain/ports";
import { notFound } from "./context";
export function getRecap(id: string, deps: RecapDependencies) {
  return deps.repository.recap(id).andThen((recap) => (recap ? ok(recap) : err(notFound)));
}
