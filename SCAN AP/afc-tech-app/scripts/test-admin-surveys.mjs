import { readFileSync } from "node:fs";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const sidebar = readFileSync(new URL("../src/components/admin/AdminSidebar.jsx", import.meta.url), "utf8");
assert(sidebar.includes('label: "Surveys"'), "admin nav labels the AHUs tab Surveys");
assert(sidebar.includes('short: "Surveys"'), "bottom nav short label is Surveys");
assert(!sidebar.includes('label: "AHUs"'), "admin nav no longer says AHUs");

const ahus = readFileSync(new URL("../src/components/admin/adminahus.jsx", import.meta.url), "utf8");
assert(ahus.includes(">Surveys<"), "Surveys page title");
assert(ahus.includes('searchParams.get("ahu")'), "Surveys tab reads ahu from the URL");
assert(ahus.includes("admin-ahu-"), "focused AHU from a job gets an anchor");
assert(ahus.includes("AHU_FOCUS_MS"), "job deep-link highlight is timed");
assert(/AHU_FOCUS_MS\s*=\s*3000/.test(ahus), "highlight lasts about 3 seconds");
assert(ahus.includes('next.delete("ahu")'), "ahu is dropped from the URL after focusing");
assert(ahus.includes("setFocusedAhuId(null)"), "highlight clears instead of staying selected");
assert(ahus.includes("{ replace: true }"), "URL cleanup does not add a history entry");
assert(!ahus.includes("= past due"), "color legend copy is gone");
assert(!ahus.includes("= within 14 days"), "due-soon legend is gone");
assert(!ahus.includes("= 18 Months"), "540-day legend is gone");

const packing = readFileSync(new URL("../src/components/admin/PackingSlipPanel.jsx", import.meta.url), "utf8");
assert(packing.includes("<details"), "packing slip is a collapsed dropdown");
assert(packing.includes("<summary"), "packing slip has a summary toggle");
assert(packing.includes("QuickBooks packing slip"), "packing slip title is still there");

const jobs = readFileSync(new URL("../src/components/admin/adminjobs.jsx", import.meta.url), "utf8");
assert(jobs.includes("/admin/ahus?"), "job modal links to the Surveys AHU tab");
assert(jobs.includes('qs.set("ahu"'), "job modal passes the AHU id");
assert(jobs.includes("openAhuInSurveys"), "job number or AC name opens that AHU");

assert(ahus.includes("askDeleteFilters"), "Surveys can delete selected filter line items");
assert(ahus.includes("deleteAdminFilters"), "Surveys bulk-deletes checked filters, not whole AHUs");
assert(ahus.includes("Check filter line items"), "Delete selected is scoped to checked rows");

const filterInfo = readFileSync(new URL("../src/components/common/FilterInfo.jsx", import.meta.url), "utf8");
assert(filterInfo.includes("Last Replaced"), "tech screen labels last replaced separately");
assert(filterInfo.includes("Last Inspected"), "tech screen has Last Inspected as its own field");
assert(filterInfo.includes("last_inspected_date"), "tech screen reads last inspected date");

console.log("admin surveys tests passed");
