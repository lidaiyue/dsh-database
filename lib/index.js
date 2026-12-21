import { apply as applyDatabase } from "./database/index.js";
import { createWorkspaceGate } from "./trust.js";

const name = "dsh-database";

function apply(ctx) {
  const gate = createWorkspaceGate(ctx, (message) => {
    try { ctx.logger?.warn?.(`dsh-database: ${message}`); } catch {}
  });
  return applyDatabase(ctx, gate);
}

export { apply, name };
