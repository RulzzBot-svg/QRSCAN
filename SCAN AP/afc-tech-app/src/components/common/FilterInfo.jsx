import { useNavigate, useParams, useLocation } from "react-router-dom";
import { useState, useRef, useEffect } from "react";

import { getAHUbyQR } from "../../api/ahu";
import { submitJob } from "../../api/jobs";

import { queueJob } from "../../offline/jobQueue";
import { cacheAHU, getCachedAHU } from "../../offline/ahuCache";
import { parseIsoToDate, formatDate } from "../../utils/dates";
import { canUseFieldAppNow } from "../../api/api";
import { hasClientToken, readClientUser } from "../../client/api";
import { filterInfoScanDestination } from "../../utils/filterInfoGate";
import { parseDpsInput } from "../../utils/dps";

const SERVICE_DATE_OPTS = { month: "2-digit", day: "2-digit", year: "numeric" };

function formatServiceDate(iso) {
  return iso ? formatDate(iso, "en-US", SERVICE_DATE_OPTS) : "Never";
}

function formatDps(value) {
  if (value === null || value === undefined || value === "") return "—";
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : "—";
}

function LastDpsLine({ value, at }) {
  if (value === null || value === undefined || value === "") {
    return <p className="text-[11px] text-base-content/50 mt-1">Last DPS: none on file</p>;
  }
  return (
    <p className="text-[11px] text-base-content/60 mt-1 select-none">
      Last DPS: <span className="font-medium tabular-nums">{formatDps(value)}</span>
      {at ? ` · ${formatDate(at, "en-US", SERVICE_DATE_OPTS)}` : ""}
    </p>
  );
}

function nextDueFromFrequency(row) {
  const last = parseIsoToDate(row.last_service_date);
  const days = Number(row.frequency_days);
  if (last && Number.isFinite(days) && days > 0) {
    const next = new Date(last.getTime());
    next.setDate(next.getDate() + days);
    return formatDate(next, "en-US", SERVICE_DATE_OPTS);
  }
  if (row.next_due_date) return formatDate(row.next_due_date, "en-US", SERVICE_DATE_OPTS);
  return "—";
}

function FilterInfo() {
  const navigate = useNavigate();
  const { ahuId } = useParams();
  const location = useLocation();
  const modalRef = useRef(null);

  const [ahu, setAhu] = useState(null);
  const [filterRows, setFilterRows] = useState([]);
  const [checked, setChecked] = useState({});
  const [notes, setNotes] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [inspected, setInspected] = useState({});
  const [tech, setTech] = useState(null);
  const [expandedRows, setExpandedRows] = useState({});
  const [initialResistance, setInitialResistance] = useState({});
  const [finalResistance, setFinalResistance] = useState({});

  /* ----------------------------- */
  /* Load technician from localStorage */
  /* ----------------------------- */
  useEffect(() => {
    let storedTech = null;
    try {
      storedTech = localStorage.getItem("tech");
    } catch {
      storedTech = null;
    }
    const dest = filterInfoScanDestination(ahuId, {
      hasTech: Boolean(storedTech) && canUseFieldAppNow(),
      hasClient: hasClientToken() && Boolean(readClientUser()),
    });
    if (dest.stay) {
      try {
        setTech(JSON.parse(storedTech));
      } catch {
        navigate("/", { replace: true });
      }
      return;
    }
    try {
      sessionStorage.setItem("post_login_path", `/FilterInfo/${ahuId}`);
      sessionStorage.setItem("post_client_path", `/client/ahu/${ahuId}`);
    } catch {
      /* ignore */
    }
    navigate(dest.path, { replace: true });
  }, [navigate, ahuId]);

  /* ----------------------------- */
  /* Online / Offline status watch */
  /* ----------------------------- */
  useEffect(() => {
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  /* ----------------------------- */
  /* Load AHU (online OR offline)  */
  /* ----------------------------- */
  useEffect(() => {
    if (!tech) return;
    let cancelled = false;

    const loadAHU = async () => {
      try {
        if (navigator.onLine) {
          try {
            const res = await getAHUbyQR(ahuId);
            if (cancelled) return;

            setAhu(res.data);
            setFilterRows(res.data.filters || []);
            await cacheAHU(res.data);
            return;
          } catch (err) {
            console.warn("Live AHU fetch failed, trying download cache", err);
          }
        }

        const cached = await getCachedAHU(ahuId);
        if (!cached) throw new Error("No cached AHU");
        if (cancelled) return;
        setAhu(cached);
        setFilterRows(cached.filters || []);
      } catch (err) {
        console.error("Error loading AHU:", err);
        alert(
          navigator.onLine
            ? "AHU not found"
            : "This AHU is not on this phone. Download the hospital while you have signal, then scan again."
        );
        navigate("/scan");
      }
    };

    loadAHU();
    return () => {
      cancelled = true;
    };
  }, [ahuId, navigate, tech]);

  /* ----------------------------- */
  /* UI helpers                    */
  /* ----------------------------- */

  const handleCompleted = (id) => {
    setChecked((prev) => ({ ...prev, [id]: !prev[id] }));
    setInspected((prev) => ({ ...prev, [id]: true }));
  };

  const handleInspected = (id) => {
    setInspected((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleNoteChange = (id, value) => {
    setNotes((prev) => ({ ...prev, [id]: value }));
  };

  const toggleRowExpansion = (id) => {
    setExpandedRows((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleInitialResistanceChange = (id, value) => {
    setInitialResistance((prev) => ({ ...prev, [id]: value }));
  };

  const handleFinalResistanceChange = (id, value) => {
    setFinalResistance((prev) => ({ ...prev, [id]: value }));
  };

  const doneCount = filterRows.filter((row) => checked[row.id] || inspected[row.id]).length;

  const openModal = () => {
    modalRef.current?.showModal();
  };

  /* ----------------------------- */
  /* Job submission (offline-safe) */
  /* ----------------------------- */
  const handleJobCompletion = async () => {
    if (!ahu || submitting) return;

    const filterPayload = filterRows.map((row) => ({
      filter_id: row.id,
      is_inspected: inspected[row.id] || false,
      is_completed: checked[row.id] || false,
      note: notes[row.id] || "",
      initial_resistance: parseDpsInput(initialResistance[row.id]),
      final_resistance: parseDpsInput(finalResistance[row.id]),
    }));

    if (!filterPayload.some((f) => f.is_completed || f.is_inspected)) {
      alert("Please complete or inspect at least one filter before submitting.");
      return;
    }

    setSubmitting(true);
    const location = await getCurrentLocation();

    // ✅ IMPORTANT: always submit the *global* AHU ID
    const resolvedAhuId = (ahu?.ahu_id || ahu?.id || ahuId);

    const jobData = {
      ahu_id: resolvedAhuId,
      overall_notes: "",
      gps_lat: location.lat,
      gps_long: location.long,
      filters: filterPayload,
      completed_at: new Date(new Date().getTime() - (new Date().getTimezoneOffset() * 60000)).toISOString(),
    };

    try {
      if (!navigator.onLine) {
        await queueJob(jobData);
        try {
          window.dispatchEvent(new Event("jobs:queued"));
        } catch {
          /* ignore */
        }
        openModal();
        return;
      }

      await submitJob(jobData);
      if (!offline) {
        // Refetch and update cache with new last_service_date
        const res = await getAHUbyQR(ahuId);
        setAhu(res.data);
        await cacheAHU(res.data);
        // notify admin UI that a job (and therefore a notification) may exist
        try { window.dispatchEvent(new Event('jobCreated')); } catch (e) { }
      }
      openModal();
    } catch (err) {
      console.error("Error submitting job:", err);
      await queueJob(jobData);
      try {
        window.dispatchEvent(new Event("jobs:queued"));
      } catch {
        /* ignore */
      }
      openModal();
    } finally {
      setSubmitting(false);
    }
  };

  /* ----------------------------- */
  /* GPS (robust fallback)         */
  /* ----------------------------- */
  const getCurrentLocation = () => {
    return new Promise((resolve) => {
      if (!navigator.onLine || !navigator.geolocation) {
        return resolve({ lat: null, long: null });
      }

      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve({
            lat: pos.coords.latitude,
            long: pos.coords.longitude,
          }),
        () => resolve({ lat: null, long: null }),
        {
          enableHighAccuracy: false,
          timeout: 4000,
          maximumAge: 300000,
        }
      );
    });
  };

  if (!tech) {
    return (
      <div data-theme="corporate" className="min-h-screen bg-base-200 flex items-center justify-center">
        <span className="loading loading-spinner loading-lg text-primary" />
      </div>
    );
  }

  /* ----------------------------- */
  /* RENDER (UNCHANGED UI)         */
  /* ----------------------------- */
  return (
    <div data-theme="corporate" className="min-h-screen bg-base-200 pb-28">
      <div className="max-w-3xl mx-auto p-4">
        {/* OFFLINE BANNER */}
        {offline && (
          <div className="mb-3 rounded-lg bg-warning/20 border border-warning p-2 text-sm">
            📶 Offline mode — using cached data
          </div>
        )}

        {/* AHU SUMMARY CARD */}
        {ahu && (
          <div className="card bg-base-100 border border-base-300 shadow-sm mb-4">
            <div className="card-body p-4">
              <div className="flex justify-between items-start gap-3">
                <div className="min-w-0">
                  <h1 className="text-xl font-bold text-primary break-words">
                    {ahu.name}
                  </h1>
                  {ahu.location && (
                    <p className="text-sm text-base-content/70 break-words">
                      📍 {ahu.location}
                    </p>
                  )}
                </div>

                <span
                  className={`badge shrink-0 ${ahu.status === "Overdue"
                    ? "badge-error"
                    : ahu.status === "Due Soon"
                      ? "badge-warning"
                      : "badge-success"
                    }`}
                >
                  {ahu.status}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* PROGRESS */}
        <div className="mb-3 text-sm text-base-content/70">
          Processed {doneCount} of {filterRows.length} filters
        </div>

        <progress
          className="progress progress-primary w-full mb-4"
          value={doneCount}
          max={filterRows.length}
        />

        {/* FILTER TABLE (DROPDOWN) */}
        <div className="space-y-2 mb-4">
          {filterRows.map((row) => (
            <div
              key={row.id}
              className={`bg-base-100 shadow rounded-lg border border-base-300 overflow-hidden ${checked[row.id] ? "border-success" : ""
                }`}
            >
              {/* Collapsed Header - Always Visible */}
              <div
                className={`p-3 md:p-4 cursor-pointer hover:bg-base-200 transition-colors ${checked[row.id] ? "bg-success/10" : ""
                  }`}
                onClick={() => toggleRowExpansion(row.id)}
              >
                <div className="flex items-start md:items-center justify-between gap-2">
                  <div className="flex-1 min-w-0 space-y-2">
                    <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm md:grid-cols-4 md:gap-4">
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Qty</div>
                        <div className="font-medium">{row.quantity}</div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Phase</div>
                        <div className="font-medium break-words">{row.phase}</div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Part</div>
                        <div className="font-medium break-words">{row.part_number}</div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Size</div>
                        <div className="font-medium break-words">{row.size}</div>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm md:grid-cols-3 md:gap-4">
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Last Replaced</div>
                        <div>
                          <span className="badge badge-success badge-sm max-w-full whitespace-nowrap">
                            {formatServiceDate(row.last_service_date)}
                          </span>
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Last Inspected</div>
                        <div>
                          <span className="badge badge-ghost badge-sm max-w-full whitespace-nowrap">
                            {formatServiceDate(row.last_inspected_date)}
                          </span>
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-base-content/60 text-xs">Next Due</div>
                        <div>
                          <span className="badge badge-outline badge-sm max-w-full whitespace-nowrap">
                            {nextDueFromFrequency(row)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div className="ml-1 md:ml-4 shrink-0">
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className={`h-5 w-5 transition-transform ${expandedRows[row.id] ? "rotate-180" : ""
                        }`}
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M19 9l-7 7-7-7"
                      />
                    </svg>
                  </div>
                </div>
              </div>

              {/* Expanded Details */}
              {expandedRows[row.id] && (
                <div className="p-4 border-t border-base-300 bg-base-100">
                  <div className="space-y-4">
                    {/* Checkboxes Row */}
                    <div className="flex flex-wrap gap-4">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          className="checkbox checkbox-primary"
                          checked={inspected[row.id] || false}
                          onChange={(e) => {
                            e.stopPropagation();
                            handleInspected(row.id);
                          }}
                          onClick={(e) => e.stopPropagation()}
                        />
                        <span className="text-sm font-medium">Inspected</span>
                      </label>

                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          className="checkbox checkbox-primary"
                          checked={checked[row.id] || false}
                          onChange={(e) => {
                            e.stopPropagation();
                            handleCompleted(row.id);
                          }}
                          onClick={(e) => e.stopPropagation()}
                        />
                        <span className="text-sm font-medium">Replaced</span>
                      </label>
                    </div>

                    {/* Resistance Fields Row */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div onClick={(e) => e.stopPropagation()}>
                        <label className="label">
                          <span className="label-text text-xs">Initial Resistance</span>
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          className="input input-bordered input-sm w-full"
                          placeholder="Enter value"
                          value={initialResistance[row.id] || ""}
                          onChange={(e) =>
                            handleInitialResistanceChange(row.id, e.target.value)
                          }
                          onClick={(e) => e.stopPropagation()}
                        />
                        <LastDpsLine
                          value={row.previous_initial_resistance}
                          at={row.previous_initial_dps_at || row.previous_dps_at}
                        />
                      </div>

                      <div onClick={(e) => e.stopPropagation()}>
                        <label className="label">
                          <span className="label-text text-xs">Final Resistance</span>
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          className="input input-bordered input-sm w-full"
                          placeholder="Enter value"
                          value={finalResistance[row.id] || ""}
                          onChange={(e) =>
                            handleFinalResistanceChange(row.id, e.target.value)
                          }
                          onClick={(e) => e.stopPropagation()}
                        />
                        <LastDpsLine
                          value={row.previous_final_resistance}
                          at={row.previous_final_dps_at || row.previous_dps_at}
                        />
                      </div>
                    </div>

                    {/* Notes Field */}
                    <div onClick={(e) => e.stopPropagation()}>
                      <label className="label">
                        <span className="label-text text-xs">Notes</span>
                      </label>
                      <textarea
                        className="textarea textarea-bordered w-full"
                        placeholder="Add notes here..."
                        rows="3"
                        value={notes[row.id] || ""}
                        onChange={(e) => handleNoteChange(row.id, e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>

        {/* ACTION BUTTONS */}
        <div className="flex flex-col sm:flex-row justify-between gap-2 mb-4 mt-3.5 pt-3">
          <button
            className="btn btn-ghost btn-outline"
            disabled={!ahu}
            onClick={() => {
              const state = (location && location.state) || {};
              if (state.buildingId) {
                navigate(`/AHU/${state.hospitalId}/building/${state.buildingId}`);
              } else if (state.hospitalId) {
                navigate(`/AHU/${state.hospitalId}`);
              } else if (ahu && ahu.hospital_id) {
                navigate(`/AHU/${ahu.hospital_id}`);
              } else {
                navigate(-1);
              }
            }}
          >
            ⬅ Back to list
          </button>

          <button className="btn btn-outline" onClick={() => navigate("/scan")}>
            Scan another QR Code
          </button>
        </div>

        {/* STICKY ACTION BAR */}
        <div className="fixed bottom-0 left-0 right-0 bg-base-100 border-t border-base-300 p-4">
          <div className="max-w-3xl mx-auto px-2">
            <button
              className={`btn btn-primary w-full ${submitting ? "loading" : ""}`}
              onClick={handleJobCompletion}
              disabled={submitting}
            >
              ✅ Complete Job
            </button>
          </div>
        </div>

        {/* SUCCESS MODAL */}
        <dialog ref={modalRef} className="modal">
          <div className="modal-box text-center w-full max-w-md mx-2 sm:mx-auto">
            <h3 className="font-bold text-lg text-primary">Job Saved!</h3>

            <p className="py-4 text-base-content/70">
              Your checklist for <strong>{ahuId}</strong> has been saved.
            </p>

            <div className="modal-action flex flex-col gap-3">
              <form method="dialog">
                <button className="btn btn-primary w-full">OK</button>
              </form>

              <button
                className="btn btn-outline w-full"
                onClick={() => navigate("/hospitals")}
              >
                Back to Hospitals
              </button>
            </div>
          </div>

          <form method="dialog" className="modal-backdrop">
            <button>close</button>
          </form>
        </dialog>
      </div>
    </div>
  );
}

export default FilterInfo;
