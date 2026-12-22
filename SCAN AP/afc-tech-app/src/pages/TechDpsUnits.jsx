import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getHospitalDpsUnits } from "../api/hospitals";
import { groupAhusByBuilding } from "../client/groupAhus";
import { formatDps } from "../utils/dps";
import { formatDate } from "../utils/dates";

const DATE_OPTS = { month: "2-digit", day: "2-digit", year: "numeric" };

function formatAsOf(value) {
  return value ? formatDate(value, "en-US", DATE_OPTS) : "—";
}

function stageLabel(filter) {
  const phase = String(filter.phase || "Filter").trim() || "Filter";
  const size = String(filter.size || "").trim() || "—";
  return `${phase} - ${size}`;
}

export default function TechDpsUnits() {
  const { hospitalId } = useParams();
  const navigate = useNavigate();
  const [hospital, setHospital] = useState(null);
  const [ahus, setAhus] = useState([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    getHospitalDpsUnits(hospitalId)
      .then((res) => {
        if (cancelled) return;
        const data = res.data || {};
        setHospital({ id: data.id, name: data.name });
        setAhus(Array.isArray(data.ahus) ? data.ahus : []);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err.response?.data?.error || "Could not load unit DPS list");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hospitalId]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ahus;
    return ahus.filter((a) => {
      const hay = [
        a.name,
        a.building,
        ...(a.filters || []).flatMap((f) => [f.phase, f.size]),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [ahus, query]);

  const groups = useMemo(() => groupAhusByBuilding(shown), [shown]);

  return (
    <div data-theme="corporate" className="min-h-screen bg-base-200 p-4">
      <div className="max-w-5xl mx-auto space-y-4">
        <button className="btn btn-ghost" onClick={() => navigate("/hospitals")}>
          ⬅ Back to Hospitals
        </button>

        <div>
          <h1 className="text-xl font-bold">Unit DPS</h1>
          <p className="text-sm text-base-content/60">
            {hospital?.name ? `${hospital.name}. ` : ""}
            Grouped by building, in walk order. Last initial and final DPS only.
            {ahus.length ? ` ${ahus.length} AHUs.` : ""}
          </p>
        </div>

        <input
          className="input input-bordered w-full"
          placeholder="Search name, building, stage, size"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        {loading ? (
          <div className="flex justify-center py-16">
            <span className="loading loading-spinner loading-lg text-primary" />
          </div>
        ) : null}

        {!loading && error ? <div className="alert alert-error text-sm">{error}</div> : null}

        {!loading && !error
          ? groups.map((group) => (
              <section key={group.building} className="space-y-2">
                <div className="flex items-baseline justify-between gap-2 px-1">
                  <h3 className="font-semibold">{group.building}</h3>
                  <span className="text-xs text-base-content/50">{group.units.length}</span>
                </div>

                <div className="space-y-2">
                  {group.units.map((a) => (
                    <article
                      key={a.id}
                      className="rounded-2xl bg-base-100 border border-base-300 p-4"
                    >
                      <p className="font-semibold">{a.name}</p>
                      {(a.filters || []).length ? (
                        <div className="mt-2 space-y-2">
                          {(a.filters || []).map((f) => (
                            <div key={f.id ?? `${f.phase}-${f.size}`}>
                              <p className="text-sm">{stageLabel(f)}</p>
                              <p className="text-xs text-base-content/70 tabular-nums">
                                initial dps: {formatDps(f.initial_dps)} | final dps:{" "}
                                {formatDps(f.final_dps)} | as of: {formatAsOf(f.as_of)}
                              </p>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-xs text-base-content/50 mt-2">No active filters</p>
                      )}
                    </article>
                  ))}
                </div>
              </section>
            ))
          : null}

        {!loading && !error && shown.length === 0 ? (
          <p className="text-sm text-base-content/50 text-center py-8">No units match that search.</p>
        ) : null}
      </div>
    </div>
  );
}
