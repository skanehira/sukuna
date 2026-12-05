import type { OpenedDatabase } from "../../../../shared/db/open";
import type { RecapDependencies } from "../domain/ports";
import { createRecapRepository } from "./repository";
export function createRecapDependencies(
  database: () => OpenedDatabase["db"],
  changed: (id: string) => void,
): RecapDependencies {
  return {
    repository: createRecapRepository(database),
    changed,
  };
}
