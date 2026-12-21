import { formatDps } from "../../utils/dps";
import { formatDate } from "../../utils/dates";

const DATE_OPTS = { month: "2-digit", day: "2-digit", year: "numeric" };

function formatAsOf(value) {
  return value ? formatDate(value, "en-US", DATE_OPTS) : "—";
}

function stageLabel(filter) {
  const phase = String(filter.phase || "Filter").trim() || "Filter";
  const size = String(filter.size || "").trim() || "—";
  return `${phase} - ${size}`;
}

/** Last initial/final DPS per filter stage, as used on the tech unit list. */
export default function UnitDpsStages({ filters }) {
  const rows = Array.isArray(filters) ? filters : [];
  if (!rows.length) {
    return <p className="text-xs text-base-content/50 mt-2">No active filters</p>;
  }
  return (
    <div className="mt-2 space-y-2">
      {rows.map((f) => (
        <div key={f.id ?? `${f.phase}-${f.size}`}>
          <p className="text-sm">{stageLabel(f)}</p>
          <p className="text-xs text-base-content/70 tabular-nums">
            initial dps: {formatDps(f.initial_dps)} | final dps: {formatDps(f.final_dps)} | as of:{" "}
            {formatAsOf(f.as_of)}
          </p>
        </div>
      ))}
    </div>
  );
}
