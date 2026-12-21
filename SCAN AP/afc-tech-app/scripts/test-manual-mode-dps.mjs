import { readFileSync } from "node:fs";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const home = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
assert(home.includes("Manual Mode"), "home still has Manual Mode");
assert(!home.includes("Unit DPS list"), "home does not have a second Unit DPS card");
assert(!home.includes("view=dps"), "home does not send techs to a separate DPS hospital picker");
assert(home.includes("last initial and final DPS"), "Manual Mode copy mentions DPS on units");

const hospitals = readFileSync(
  new URL("../src/components/common/HospitalCards.jsx", import.meta.url),
  "utf8"
);
assert(!hospitals.includes("view=dps"), "hospital list is one path");
assert(!hospitals.includes("/tech/dps/"), "hospital cards do not open a separate DPS page");
assert(hospitals.includes("/buildings/${hospital.id}"), "manual mode still opens buildings");

const buildings = readFileSync(
  new URL("../src/components/common/BuildingsPage.jsx", import.meta.url),
  "utf8"
);
assert(!buildings.includes("/tech/dps/"), "buildings page does not duplicate Unit DPS");

const ahuPage = readFileSync(new URL("../src/components/common/AHUPage.jsx", import.meta.url), "utf8");
assert(ahuPage.includes("getHospitalDpsUnits"), "AHU list loads last DPS");
assert(ahuPage.includes("UnitDpsStages"), "AHU cards show last DPS stages");

const redirect = readFileSync(new URL("../src/pages/TechDpsUnits.jsx", import.meta.url), "utf8");
assert(redirect.includes("Navigate"), "old /tech/dps URL redirects into Manual Mode");
assert(redirect.includes("/buildings/"), "old DPS URL lands on that hospital's buildings");

console.log("manual mode dps tests passed");
