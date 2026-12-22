import { readFileSync } from "node:fs";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const home = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
assert(home.includes("Manual Mode"), "home still has Manual Mode");
assert(!home.includes("Unit DPS list"), "home does not have a second Unit DPS card");
assert(!home.includes("view=dps"), "home does not send techs to a separate DPS hospital picker");

const hospitals = readFileSync(
  new URL("../src/components/common/HospitalCards.jsx", import.meta.url),
  "utf8"
);
assert(hospitals.includes("/buildings/${hospital.id}"), "View Buildings still opens buildings");
assert(hospitals.includes("/tech/dps/${hospital.id}"), "Unit DPS button opens the original DPS list");
assert(!hospitals.includes("/tech/signoff"), "Tech Sign-off is not on the hospital card");
assert(!hospitals.includes("view=dps"), "hospital list is not a second home picker");

const ahuPage = readFileSync(new URL("../src/components/common/AHUPage.jsx", import.meta.url), "utf8");
assert(!ahuPage.includes("getHospitalDpsUnits"), "AHU checklist cards do not load the DPS list");
assert(!ahuPage.includes("UnitDpsStages"), "AHU checklist cards do not inline DPS stages");

const dpsPage = readFileSync(new URL("../src/pages/TechDpsUnits.jsx", import.meta.url), "utf8");
assert(dpsPage.includes("getHospitalDpsUnits"), "Unit DPS page still loads last DPS");
assert(dpsPage.includes("groupAhusByBuilding"), "Unit DPS page still groups by building");
assert(dpsPage.includes("initial dps"), "Unit DPS page still shows initial DPS");
assert(!dpsPage.includes("<Navigate"), "Unit DPS is a real page, not a redirect");

console.log("manual mode dps tests passed");
