import { readFileSync } from "node:fs";
import { parseDpsInput } from "../src/utils/dps.js";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

assert(parseDpsInput("") === null, "blank DPS is null");
assert(parseDpsInput("   ") === null, "whitespace DPS is null");
assert(parseDpsInput(null) === null, "null DPS is null");
assert(parseDpsInput(undefined) === null, "undefined DPS is null");
assert(parseDpsInput("abc") === null, "junk DPS is null");
assert(parseDpsInput("0.42") === 0.42, "typed DPS is kept");
assert(parseDpsInput("0") === 0, "explicit 0 is a real reading");
assert(parseDpsInput(0) === 0, "numeric 0 is a real reading");

const filterInfo = readFileSync(new URL("../src/components/common/FilterInfo.jsx", import.meta.url), "utf8");
assert(filterInfo.includes("Last Replaced"), "FilterInfo has Last Replaced");
assert(filterInfo.includes("Last Inspected"), "FilterInfo has Last Inspected as its own field");
assert(filterInfo.includes("Next Due"), "FilterInfo has Next Due");
assert(filterInfo.includes("parseDpsInput"), "FilterInfo submits DPS through parseDpsInput");
assert(
  !filterInfo.includes("Inspected {formatServiceDate"),
  "Last Inspected is not a subtitle under Last Replaced"
);
assert(filterInfo.includes("nextDueFromFrequency(row)"), "Next due still uses last replaced");
assert(
  filterInfo.includes("previous_initial_dps_at"),
  "Last initial DPS date is independent of a blank new reading"
);

console.log("filterinfo dps tests passed");
