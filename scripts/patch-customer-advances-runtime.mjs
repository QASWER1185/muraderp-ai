import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const path = "/app/backend/dist/routes/customer.routes.js";
const source = readFileSync(path, "utf8");
const expectedDigest = "4cf665801750b4cc3746cfa9f43c7c6cc56afbd535e8a4e4e4d200a26b949d57";
if (createHash("sha256").update(source).digest("hex") !== expectedDigest) {
  throw new Error("The production customer router differs from the verified base");
}
const detail = '    router.get("/:id",';
const original = "        response.status(200).json({ data: customer });";
const handler = source.indexOf(detail);
const offset = source.indexOf(original, handler);
if (handler < 0 || offset < 0) throw new Error("Production customer detail handler was not found");
const replacement = [
  "        const advance = await readCustomerAdvance(identity.organizationId, identity.branchId, customer.id);",
  '        response.setHeader("Cache-Control", "no-store");',
  "        response.status(200).json({ data: { ...customer,",
  "            advance_balance: advance.balances[0]?.advance_balance ?? 0, advance_history: advance.history,",
  "        } });",
].join("\n");
writeFileSync(path, 'import { readCustomerAdvance } from "../repositories/customer-payment-browser.repository.js";\n' +
  source.slice(0, offset) + replacement + source.slice(offset + original.length));
