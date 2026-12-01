// AdminAHUs.jsx
// Redesigned Admin AHU UI: two-pane layout
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { API } from "../../api/api";
import { deleteAdminAhus, deleteAdminFilters, fetchFiltersByAhuIds } from "../../api/admin";
import { allSelectableFilterObjects } from "../../utils/filterSelection";
import AdminFilterEditorInline from "./adminInlineEditor";
import SupervisorSignoff from "../common/SupervisorSignoff";
import PackingSlipPanel from "./PackingSlipPanel";
import PackingSlipReviewModal from "./PackingSlipReviewModal";
import QrLabelPrintModal from "./QrLabelPrintModal";
import { buildQrLabels } from "../../utils/qrLabels";
import QbCopyResultModal from "./QbCopyResultModal";
import SurveyImportModal from "./SurveyImportModal";
import {
  copyPackingSlipToClipboard,
  countPackingSlipItems,
  qbCopySummary,
  selectionToFiltersByAhu,
} from "../../utils/qbPackingSlip";

const naturalAhuSort = (a, b) => {
  const A = String(a ?? "");
  const B = String(b ?? "");
  const numA = (A.match(/\d+/) || [null])[0];
  const numB = (B.match(/\d+/) || [null])[0];
  if (numA != null && numB != null) {
    const nA = parseInt(numA, 10);
    const nB = parseInt(numB, 10);
    const preA = A.split(numA)[0].trim().toLowerCase();
    const preB = B.split(numB)[0].trim().toLowerCase();
    if (preA !== preB) return preA.localeCompare(preB);
    if (nA !== nB) return nA - nB;
    return A.localeCompare(B, undefined, { numeric: true, sensitivity: "base" });
  }
  if (numA != null && numB == null) return -1;
  if (numA == null && numB != null) return 1;
  return A.localeCompare(B, undefined, { numeric: true, sensitivity: "base" });
};

const AHU_FOCUS_MS = 3000;

function AdminAHUs() {
  const [searchParams, setSearchParams] = useSearchParams();
  const hospitalFromUrl = searchParams.get("hospital");
  const ahuFromUrl = searchParams.get("ahu");
  const [focusedAhuId, setFocusedAhuId] = useState(() =>
    ahuFromUrl ? String(ahuFromUrl) : null
  );
  const [ahus, setAhus] = useState([]);
  const [hospitals, setHospitals] = useState([]);
  const [loading, setLoading] = useState(true);

  // UI state
  const [hospitalQuery, setHospitalQuery] = useState(""); // searches hospitals in the left pane
  const [ahuQuery, setAhuQuery] = useState(""); // searches AHUs in the right pane
  const [selected, setSelected] = useState({}); // { [ahuId]: true }
  const [selectedHospitalKey, setSelectedHospitalKey] = useState(
    () => (hospitalFromUrl ? String(hospitalFromUrl) : null)
  );
  const [showImport, setShowImport] = useState(false);
  const [showSignoff, setShowSignoff] = useState(false);
  const [showAddAhu, setShowAddAhu] = useState(false);
  const [newAhuHospital, setNewAhuHospital] = useState(null);
  const [newAhuBuilding, setNewAhuBuilding] = useState("");
  const [newAhuName, setNewAhuName] = useState("");
  const [newAhuLocation, setNewAhuLocation] = useState("");
  const [newAhuNotes, setNewAhuNotes] = useState("");
  const [selectedFiltersForQB, setSelectedFiltersForQB] = useState({});
  const [manualReviewData, setManualReviewData] = useState(null);
  const [qbCopyResult, setQbCopyResult] = useState(null);
  const [buildingFilter, setBuildingFilter] = useState("");
  const [showAllHospitals, setShowAllHospitals] = useState(() => Boolean(hospitalFromUrl));
  const [qrPrint, setQrPrint] = useState({
    open: false,
    loading: false,
    labels: [],
    title: "AHU QR Labels",
    error: "",
  });
  const [ahuPartial, setAhuPartial] = useState({});
  const [preloadedFiltersByAhu, setPreloadedFiltersByAhu] = useState({});
  const [filtersBulkError, setFiltersBulkError] = useState("");
  const [filtersReloadToken, setFiltersReloadToken] = useState(0);
  const [visibleAhus, setVisibleAhus] = useState(50);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const filterEditorRefs = useRef(new Map());
  const selectAllIdsRef = useRef(new Set());

  const HOSPITAL_PREVIEW_LIMIT = 10;

  // NEW: Global (page-level) filter bar state (independent of tables)
  const [globalFilters, setGlobalFilters] = useState({
    frequency: "all", // all | 30 | 60 | 90 | 180 | 365
    status: "all", // all | ok | due_soon | overdue | pending | inactive
    nextFrom: "", // yyyy-mm-dd
    nextTo: "", // yyyy-mm-dd
  });

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true);
      try {
        const res = await API.get("/admin/ahus");
        setAhus(Array.isArray(res.data) ? res.data : []);
        const hr = await API.get("/admin/hospitals");
        setHospitals(Array.isArray(hr.data) ? hr.data : []);
      } catch (e) {
        console.error(e);
        setAhus([]);
        setHospitals([]);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, []);

  useEffect(() => {
    if (hospitalFromUrl) {
      setSelectedHospitalKey(String(hospitalFromUrl));
      setShowAllHospitals(true);
    }
  }, [hospitalFromUrl]);

  useEffect(() => {
    if (!focusedAhuId || !ahus.length) return;
    const target = ahus.find((a) => String(a.id) === String(focusedAhuId));
    if (!target) return;
    if (target.hospital_id != null) {
      setSelectedHospitalKey(String(target.hospital_id));
      setShowAllHospitals(true);
    }
  }, [focusedAhuId, ahus]);

  // Drop `ahu` from the URL so refresh / saves don't keep jumping back to it.
  useEffect(() => {
    if (!searchParams.has("ahu")) return;
    const next = new URLSearchParams(searchParams);
    next.delete("ahu");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // helper to refresh data after mutations
  const refreshData = async () => {
    setPreloadedFiltersByAhu({});
    setFiltersReloadToken((n) => n + 1);
    try {
      const res = await API.get("/admin/ahus");
      setAhus(Array.isArray(res.data) ? res.data : []);
      const hr = await API.get("/admin/hospitals");
      setHospitals(Array.isArray(hr.data) ? hr.data : []);
    } catch (e) {
      console.error(e);
    }
  };

  // Group by hospital then building (LEFT PANEL — unchanged)
  const grouped = useMemo(() => {
    const map = new Map();
    for (const a of ahus) {
      const hKey = a.hospital_id != null ? String(a.hospital_id) : "unknown";
      const hName = a.hospital || "Unknown";
      if (!map.has(hKey)) map.set(hKey, { hospitalKey: hKey, hospitalName: hName, items: [] });
      map.get(hKey).items.push(a);
    }
    const groups = Array.from(map.values()).sort((x, y) => x.hospitalName.localeCompare(y.hospitalName));
    for (const g of groups) {
      const bmap = new Map();
      for (const a of g.items) {
        const b = a.building || "(No building)";
        if (!bmap.has(b)) bmap.set(b, []);
        bmap.get(b).push(a);
      }
      g.buildings = Array.from(bmap.entries()).map(([name, items]) => ({
        buildingName: name,
        items: items.sort((p, q) => naturalAhuSort(p.id, q.id)),
      }));
    }
    return groups;
  }, [ahus]);

  // NOTE: This is your existing "Search ALL AHUs..." behavior (searches through all AHUs)
  const filtered = useMemo(() => {
    const q = (ahuQuery || "").toLowerCase();
    const list = ahus.filter((a) => {
      if (selectedHospitalKey && String(a.hospital_id) !== String(selectedHospitalKey)) return false;
      if (!q) return true;
      return (
        String(a.id || "").toLowerCase().includes(q) ||
        String(a.name || "").toLowerCase().includes(q) ||
        String(a.building || "").toLowerCase().includes(q) ||
        String(a.location || "").toLowerCase().includes(q) ||
        String(a.excel_block || a.group || a.display_name || "").toLowerCase().includes(q)
      );
    });
    if (!focusedAhuId) return list;
    const hit = list.find((a) => String(a.id) === String(focusedAhuId));
    if (!hit) return list;
    return [hit, ...list.filter((a) => a !== hit)];
  }, [ahus, ahuQuery, selectedHospitalKey, focusedAhuId]);

  const selectedFilterRows = useMemo(() => {
    const ahuById = new Map((ahus || []).map((a) => [String(a.id), a]));
    const rows = [];
    for (const [ahuId, arr] of Object.entries(selectedFiltersForQB || {})) {
      const ahu = ahuById.get(String(ahuId));
      for (const f of arr || []) {
        if (f?.id == null || String(f.id).startsWith("new-")) continue;
        rows.push({
          id: f.id,
          ahu_id: ahuId,
          ahu_name: ahu?.name || ahuId,
          phase: f.phase,
          part_number: f.part_number,
          size: f.size,
        });
      }
    }
    return rows;
  }, [selectedFiltersForQB, ahus]);

  const visibleAhusList = useMemo(
    () => filtered.slice(0, visibleAhus),
    [filtered, visibleAhus]
  );

  useEffect(() => {
    if (!focusedAhuId || loading) return;
    const el = document.getElementById(`admin-ahu-${focusedAhuId}`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [focusedAhuId, loading, visibleAhusList]);

  useEffect(() => {
    if (!focusedAhuId || loading) return;
    const t = window.setTimeout(() => setFocusedAhuId(null), AHU_FOCUS_MS);
    return () => window.clearTimeout(t);
  }, [focusedAhuId, loading]);

  const selectedHospitalName = useMemo(
    () => grouped.find((g) => String(g.hospitalKey) === String(selectedHospitalKey))?.hospitalName || "",
    [grouped, selectedHospitalKey]
  );
  const visibleAhuIdsKey = visibleAhusList.map((a) => String(a.id)).join(",");

  useEffect(() => {
    const ids = visibleAhuIdsKey ? visibleAhuIdsKey.split(",") : [];
    const missing = ids.filter((id) => preloadedFiltersByAhu[id] === undefined);
    if (!missing.length) {
      setFiltersBulkError("");
      return undefined;
    }

    let cancelled = false;
    setFiltersBulkError("");
    fetchFiltersByAhuIds(missing)
      .then((map) => {
        if (cancelled) return;
        setPreloadedFiltersByAhu((prev) => ({ ...prev, ...map }));
      })
      .catch((e) => {
        console.error("Error loading filters:", e);
        if (!cancelled) {
          setFiltersBulkError("Could not load filters. Wait a moment and retry.");
        }
      });

    return () => {
      cancelled = true;
    };
    // Reload when the visible AHU set changes or the user hits Retry / refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleAhuIdsKey, filtersReloadToken]);

  const setEditorRef = (ahuId) => (el) => {
    if (el) filterEditorRefs.current.set(ahuId, el);
    else filterEditorRefs.current.delete(ahuId);
  };

  useEffect(() => {
    if (!selectAllIdsRef.current.size) return;
    const ids = visibleAhuIdsKey ? visibleAhuIdsKey.split(",") : [];
    for (const id of ids) {
      if (!selectAllIdsRef.current.has(id) && !selectAllIdsRef.current.has(Number(id))) continue;
      filterEditorRefs.current.get(Number(id))?.selectAllActive?.()
        || filterEditorRefs.current.get(id)?.selectAllActive?.();
    }
  }, [visibleAhuIdsKey]);

  // multi-select: AHU checkbox also selects/clears every active filter in that AHU
  const toggleSelect = (id) => {
    const nextChecked = !(selected[id] || selected[String(id)]);
    setSelected((s) => ({ ...s, [id]: nextChecked }));
    setAhuPartial((p) => ({ ...p, [id]: false }));
    if (!nextChecked) {
      selectAllIdsRef.current.delete(id);
      selectAllIdsRef.current.delete(String(id));
    }
    const editor = filterEditorRefs.current.get(id);
    if (nextChecked) editor?.selectAllActive?.();
    else editor?.clearAll?.();
  };

  const clearFilterSelection = () => {
    selectAllIdsRef.current = new Set();
    setSelected({});
    setAhuPartial({});
    setSelectedFiltersForQB({});
    for (const editor of filterEditorRefs.current.values()) {
      editor?.clearAll?.();
    }
  };

  const handleBulkAction = (action) => {
    const ids = Object.keys(selected).filter((k) => selected[k]);
    if (!ids.length) return alert("No rows selected");
    alert(`${action} on ${ids.length} AHU(s)`);
  };

  const askDeleteAhus = (rows) => {
    const list = (rows || []).filter(Boolean);
    if (!list.length) return;
    setDeleteConfirm({ ahus: list });
  };

  const askDeleteFilters = (rows) => {
    const list = (rows || []).filter(Boolean);
    if (!list.length) return;
    setDeleteConfirm({ filters: list });
  };

  const confirmDeleteFilters = async () => {
    const list = deleteConfirm?.filters || [];
    if (!list.length) return;
    setDeleting(true);
    try {
      await deleteAdminFilters(list.map((f) => f.id));
      const gone = new Set(list.map((f) => String(f.id)));
      const ahuIds = new Set(list.map((f) => String(f.ahu_id)));
      setSelectedFiltersForQB((prev) => {
        const next = { ...prev };
        for (const ahuId of Object.keys(next)) {
          const kept = (next[ahuId] || []).filter((f) => !gone.has(String(f.id)));
          if (kept.length) next[ahuId] = kept;
          else delete next[ahuId];
        }
        return next;
      });
      setSelected((s) => {
        const next = { ...s };
        for (const id of ahuIds) {
          delete next[id];
          delete next[Number(id)];
        }
        return next;
      });
      setAhuPartial((p) => {
        const next = { ...p };
        for (const id of ahuIds) {
          delete next[id];
          delete next[Number(id)];
        }
        return next;
      });
      setDeleteConfirm(null);
      await refreshData();
    } catch (err) {
      console.error("Delete filters failed", err);
      alert(err.response?.data?.error || "Failed to delete selected line items");
    } finally {
      setDeleting(false);
    }
  };

  const confirmDeleteAhus = async () => {
    const list = deleteConfirm?.ahus || [];
    if (!list.length) return;
    setDeleting(true);
    try {
      await deleteAdminAhus(list.map((a) => a.id));
      const gone = new Set(list.map((a) => String(a.id)));
      setSelected((s) => {
        const next = { ...s };
        for (const id of gone) {
          delete next[id];
          delete next[Number(id)];
        }
        return next;
      });
      setAhuPartial((p) => {
        const next = { ...p };
        for (const id of gone) {
          delete next[id];
          delete next[Number(id)];
        }
        return next;
      });
      setSelectedFiltersForQB((prev) => {
        const next = { ...prev };
        for (const id of gone) {
          delete next[id];
          delete next[Number(id)];
        }
        return next;
      });
      setDeleteConfirm(null);
      await refreshData();
    } catch (err) {
      console.error("Delete AHU failed", err);
      alert(err.response?.data?.error || "Failed to delete AHU(s)");
    } finally {
      setDeleting(false);
    }
  };

  const handlePrintQr = async (ahusOverride) => {
    const selectedAhus = ahus.filter((a) => selected[a.id] || selected[String(a.id)]);
    const selectedIds = selectedAhus.map((a) => a.id);
    const ahusToPrint = Array.isArray(ahusOverride) && ahusOverride.length
      ? ahusOverride
      : (selectedAhus.length ? selectedAhus : filtered);

    if (!ahusToPrint.length) {
      alert("Select AHUs or a hospital first, then click QR.");
      return;
    }

    if (!selectedIds.length && !ahusOverride?.length && ahusToPrint.length > 20) {
      const ok = window.confirm(
        `No rows selected. Print QR labels for all ${ahusToPrint.length} AHUs currently shown?`
      );
      if (!ok) return;
    }

    const hospitalNames = [...new Set(ahusToPrint.map((a) => a.hospital).filter(Boolean))];
    const title =
      hospitalNames.length === 1
        ? `QR Codes — ${hospitalNames[0]}`
        : "AHU QR Labels";

    setQrPrint({ open: true, loading: true, labels: [], title, error: "" });
    try {
      const labels = await buildQrLabels(ahusToPrint);
      setQrPrint({ open: true, loading: false, labels, title, error: "" });
    } catch (err) {
      console.error("QR label generation failed", err);
      setQrPrint({
        open: true,
        loading: false,
        labels: [],
        title,
        error: "Failed to generate QR labels.",
      });
    }
  };

  const clearGlobalFilters = () => {
    setGlobalFilters({ frequency: "all", status: "all", nextFrom: "", nextTo: "" });
  };

  const handleFilterSelection = (ahuId, selectedFilterObjects, meta) => {
    setSelectedFiltersForQB((prev) => ({
      ...prev,
      [ahuId]: selectedFilterObjects || [],
    }));
    if (!meta) return;
    setSelected((s) => {
      const alreadyOn = !!(s[ahuId] || s[String(ahuId)]);
      // Checking the AHU header can report 0 filters in the same tick; keep the header checked.
      if (alreadyOn && !meta.allSelected && !meta.someSelected) return s;
      return { ...s, [ahuId]: !!meta.allSelected };
    });
    setAhuPartial((p) => ({ ...p, [ahuId]: !!meta.someSelected }));
  };

  const handleManualReviewOpen = (filtersByAhu) => {
    setManualReviewData(filtersByAhu);
  };

  const filtersByAhuFromChecks = () =>
    selectionToFiltersByAhu(selectedFiltersForQB, ahus);

  const copySelectionForQb = async () => {
    const filtersByAhu = filtersByAhuFromChecks();
    const itemCount = countPackingSlipItems(filtersByAhu);
    if (!itemCount) {
      alert("Check AHUs or filters first, then copy.");
      return;
    }
    try {
      await copyPackingSlipToClipboard(filtersByAhu, { mode: "special" });
      setQbCopyResult(qbCopySummary(filtersByAhu, "special"));
    } catch (err) {
      console.error(err);
      alert("Could not copy. Allow clipboard access for this site, then try again.");
    }
  };

  const selectAllHospitalForQb = async () => {
    if (!selectedHospitalKey) {
      alert("Pick a hospital on the left first.");
      return;
    }
    const rows = filtered;
    if (!rows.length) {
      alert("No AHUs on this hospital.");
      return;
    }
    setSelectingAll(true);
    try {
      const ids = rows.map((a) => a.id);
      selectAllIdsRef.current = new Set(ids.flatMap((id) => [id, String(id)]));
      setVisibleAhus((v) => Math.max(v, rows.length));
      setSelected(Object.fromEntries(ids.map((id) => [id, true])));
      setAhuPartial((p) => {
        const next = { ...p };
        for (const id of ids) next[id] = false;
        return next;
      });

      const missing = ids.filter((id) => preloadedFiltersByAhu[String(id)] === undefined);
      let filterMap = { ...preloadedFiltersByAhu };
      if (missing.length) {
        const fetched = await fetchFiltersByAhuIds(missing);
        filterMap = { ...filterMap, ...fetched };
        setPreloadedFiltersByAhu((prev) => ({ ...prev, ...fetched }));
      }

      const nextQB = {};
      for (const a of rows) {
        const list = filterMap[String(a.id)] || filterMap[a.id] || [];
        nextQB[a.id] = allSelectableFilterObjects(list);
      }
      setSelectedFiltersForQB(nextQB);

      for (const id of ids) {
        filterEditorRefs.current.get(id)?.selectAllActive?.();
      }

      const filtersByAhu = selectionToFiltersByAhu(nextQB, ahus);
      const itemCount = countPackingSlipItems(filtersByAhu);
      if (!itemCount) {
        alert("No active filters to copy on this hospital.");
        return;
      }
      await copyPackingSlipToClipboard(filtersByAhu, { mode: "special" });
      setQbCopyResult(qbCopySummary(filtersByAhu, "special"));
    } catch (err) {
      console.error(err);
      alert("Could not select all / copy. Allow clipboard access for this site, then try again.");
    } finally {
      setSelectingAll(false);
    }
  };

  const manualSelectionCount = Object.values(selectedFiltersForQB).reduce(
    (n, arr) => n + (arr?.length || 0),
    0
  );

  if (loading) {
    return (
      <div className="p-8 text-center">
        <span className="loading loading-spinner loading-lg"></span>
      </div>
    );
  }

  return (
    <div data-theme="corporate" className="bg-base-200">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between mb-3 gap-2">
        <div>
          <h1 className="text-lg sm:text-xl font-bold">Surveys</h1>
          <div className="text-xs opacity-70">Compact view with always-visible filters</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn btn-xs" onClick={() => setShowImport(true)} type="button">
            Import
          </button>
          <button className="btn btn-xs btn-primary" onClick={() => setShowAddAhu(true)} type="button">
            Add AHU
          </button>
          <button
            className="btn btn-xs btn-outline btn-accent"
            onClick={selectAllHospitalForQb}
            disabled={!selectedHospitalKey || selectingAll || !filtered.length}
            type="button"
            title={
              selectedHospitalKey
                ? "Check every filter on this hospital and copy for QuickBooks paste"
                : "Pick a hospital first"
            }
          >
            {selectingAll ? "Selecting…" : "Select all"}
          </button>
          <button
            className={`btn btn-xs ${manualSelectionCount ? "btn-accent" : "btn-disabled"}`}
            onClick={copySelectionForQb}
            disabled={!manualSelectionCount}
            type="button"
          >
            Copy for QuickBooks
          </button>
          <button
            className={`btn btn-xs ${manualSelectionCount ? "btn-outline" : "btn-disabled"}`}
            onClick={() => handleManualReviewOpen(filtersByAhuFromChecks())}
            disabled={!manualSelectionCount}
            type="button"
          >
            Review first
          </button>
          <button className="btn btn-xs btn-secondary" onClick={() => setShowSignoff(true)} type="button">
            Sign-off
          </button>
        </div>
      </div>

      <PackingSlipPanel
        hospitals={hospitals}
        selectedHospitalKey={selectedHospitalKey}
        selectedFiltersForQB={selectedFiltersForQB}
        ahus={ahus}
        selectingAll={selectingAll}
        onSelectAllHospital={selectAllHospitalForQb}
        onOpenManualReview={handleManualReviewOpen}
        onCopied={setQbCopyResult}
      />

      <div className="flex flex-col lg:flex-row gap-3">
        {selectedHospitalKey ? (
          <button
            type="button"
            className="lg:hidden btn btn-ghost btn-sm justify-start"
            onClick={() => setSelectedHospitalKey(null)}
          >
            ← Hospitals
            {selectedHospitalName ? <span className="font-semibold truncate"> · {selectedHospitalName}</span> : null}
          </button>
        ) : null}
        {/* Left: Hospital tree — full width on phone until a hospital is picked */}
          <aside
            className={`w-full lg:w-64 bg-base-100 border border-base-300 rounded-lg p-3 overflow-auto max-h-64 lg:max-h-[calc(100vh-150px)] shrink-0 ${
              selectedHospitalKey ? "hidden lg:block" : ""
            }`}
          >
            <div className="font-medium mb-2">Hospitals</div>
            <input
              className="input input-sm input-bordered w-full mb-2"
              placeholder="Search hospitals..."
              onChange={(e) => setHospitalQuery(e.target.value)}
              value={hospitalQuery}
            />
            <input
              className="input input-sm input-bordered w-full mb-3"
              placeholder="Filter by building name..."
              onChange={(e) => setBuildingFilter(e.target.value)}
              value={buildingFilter}
            />
          <div className="space-y-2">
                {(() => {
                  const filteredHospitals = grouped.filter(g => {
                  if (hospitalQuery && !g.hospitalName.toLowerCase().includes(hospitalQuery.toLowerCase())) return false;
                  if (buildingFilter) {
                    const has = g.buildings.some(b => b.buildingName.toLowerCase().includes(buildingFilter.toLowerCase()));
                    if (!has) return false;
                  }
                  return true;
                });
                  const visible = (showAllHospitals || hospitalQuery || buildingFilter)
                    ? filteredHospitals
                    : filteredHospitals.slice(0, HOSPITAL_PREVIEW_LIMIT);
                  return (
                    <>
                      {visible.map((g) => {
              const total = g.items.length;
              const overdue = g.items.reduce((s, x) => s + (x.overdue_count || 0), 0);
              return (
                <div
                  key={g.hospitalKey}
                  onClick={() => setSelectedHospitalKey(selectedHospitalKey === g.hospitalKey ? null : g.hospitalKey)}
                  className={`p-2 rounded hover:bg-base-200 cursor-pointer ${
                    selectedHospitalKey === g.hospitalKey ? "bg-primary/10" : ""
                  }`}
                >
                  <div className="flex justify-between items-center gap-1">
                    <div className="truncate font-semibold">{g.hospitalName}</div>
                    <div className="text-xs opacity-70 shrink-0">{total}</div>
                  </div>
                  <div className="text-xs mt-1 flex flex-wrap gap-1.5 items-center">
                    <span className="badge badge-sm badge-error">{overdue} overdue</span>
                  </div>
                </div>
              );
            })}
                      {!showAllHospitals && !hospitalQuery && !buildingFilter && filteredHospitals.length > HOSPITAL_PREVIEW_LIMIT && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs w-full"
                          onClick={() => setShowAllHospitals(true)}
                        >
                          Display all ({filteredHospitals.length})
                        </button>
                      )}
                      {showAllHospitals && filteredHospitals.length > HOSPITAL_PREVIEW_LIMIT && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs w-full"
                          onClick={() => setShowAllHospitals(false)}
                        >
                          Show less
                        </button>
                      )}
                    </>
                  );
                })()}
          </div>
        </aside>

        {/* Right: compact AHU list with always-visible filters */}
        <section className={`flex-1 w-full min-w-0 ${selectedHospitalKey ? "" : "hidden lg:block"}`}>
          <div className="bg-base-100 border border-base-300 rounded-lg">
            {/* Top toolbar (kept) */}
            <div className="p-2 border-b space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 shrink-0">
                  <div className="text-sm font-semibold">AHUs</div>
                  <div className="text-xs opacity-70">{filtered.length} shown</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    placeholder="Search ALL AHUs..."
                    value={ahuQuery}
                    onChange={(e) => setAhuQuery(e.target.value)}
                    className="input input-xs input-bordered w-full sm:w-56 lg:w-72"
                  />
                  <button className="btn btn-xs" onClick={() => handleBulkAction("Export CSV")} type="button">
                    Export
                  </button>
                  <button className="btn btn-xs btn-warning" onClick={() => handlePrintQr()} type="button">
                    QR
                  </button>
                  <button
                    className="btn btn-xs btn-error"
                    onClick={() => askDeleteFilters(selectedFilterRows)}
                    type="button"
                    disabled={deleting || selectedFilterRows.length === 0}
                    title={
                      selectedFilterRows.length
                        ? `Delete ${selectedFilterRows.length} checked line item(s)`
                        : "Check filter line items, then delete them"
                    }
                  >
                    {selectedFilterRows.length
                      ? `Delete selected (${selectedFilterRows.length})`
                      : "Delete selected"}
                  </button>
                  <button
                    className="btn btn-xs btn-outline btn-accent"
                    onClick={selectAllHospitalForQb}
                    disabled={!selectedHospitalKey || selectingAll || !filtered.length}
                    type="button"
                    title={
                      selectedHospitalKey
                        ? "Check every AHU and filter on this hospital, then copy for QuickBooks"
                        : "Pick a hospital first"
                    }
                  >
                    {selectingAll ? "Selecting…" : "Select all"}
                  </button>
                  <button className="btn btn-xs btn-ghost" onClick={clearFilterSelection} type="button">
                    Clear selection
                  </button>
                </div>
              </div>
            </div>

            {/* ✅ NEW: GLOBAL FILTER BAR (independent of the tables) */}
            <div className="px-3 py-2 border-b bg-base-100">
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex items-center gap-2">
                  <div className="text-xs font-semibold">Frequency:</div>
                  <select
                    className="select select-xs select-bordered"
                    value={globalFilters.frequency}
                    onChange={(e) => setGlobalFilters((f) => ({ ...f, frequency: e.target.value }))}
                  >
                    <option value="all">All</option>
                    <option value="30">30d</option>
                    <option value="60">60d</option>
                    <option value="90">90d</option>
                    <option value="180">180d</option>
                    <option value="365">365d</option>
                    <option value="540">18mo</option>
                    <option value="730">2yr</option>
                    <option value="1095">3yr</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <div className="text-xs font-semibold">Status:</div>
                  <select
                    className="select select-xs select-bordered"
                    value={globalFilters.status}
                    onChange={(e) => setGlobalFilters((f) => ({ ...f, status: e.target.value }))}
                  >
                    <option value="all">All</option>
                    <option value="ok">OK</option>
                    <option value="due_soon">Due Soon</option>
                    <option value="overdue">Overdue</option>
                    <option value="pending">Pending</option>
                    <option value="inactive">Inactive</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <div className="text-xs font-semibold">Next Date From:</div>
                  <input
                    type="date"
                    className="input input-xs input-bordered"
                    value={globalFilters.nextFrom}
                    onChange={(e) => setGlobalFilters((f) => ({ ...f, nextFrom: e.target.value }))}
                  />
                </div>

                <div className="flex items-center gap-2">
                  <div className="text-xs font-semibold">To:</div>
                  <input
                    type="date"
                    className="input input-xs input-bordered"
                    value={globalFilters.nextTo}
                    onChange={(e) => setGlobalFilters((f) => ({ ...f, nextTo: e.target.value }))}
                  />
                </div>

                <button className="btn btn-xs btn-ghost ml-auto" onClick={clearGlobalFilters} type="button">
                  Clear filters
                </button>
              </div>
            </div>

            {/* Compact card list */}
            <div className="p-2 overflow-auto lg:max-h-[calc(100vh-240px)] space-y-2">
              {filtersBulkError ? (
                <div className="alert alert-warning text-sm py-2">
                  <span>{filtersBulkError}</span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      setPreloadedFiltersByAhu({});
                      setFiltersReloadToken((n) => n + 1);
                    }}
                  >
                    Retry
                  </button>
                </div>
              ) : null}
              {visibleAhusList.map((a) => {
                const focused = focusedAhuId && String(a.id) === String(focusedAhuId);
                return (
                  <div
                    key={`${a.id}-${filtersReloadToken}`}
                    id={`admin-ahu-${a.id}`}
                    className={`border rounded-lg overflow-hidden ${
                      focused ? "border-primary ring-2 ring-primary/40" : "border-base-300"
                    }`}
                  >
                    {/* Compact AHU header */}
                    <div className="bg-base-200 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-3 flex-1 min-w-0">
                        <input
                          type="checkbox"
                          checked={!!selected[a.id]}
                          ref={(el) => {
                            if (el) el.indeterminate = !!ahuPartial[a.id] && !selected[a.id];
                          }}
                          onChange={() => toggleSelect(a.id)}
                          className="checkbox checkbox-xs"
                          title="Select all filters in this AHU"
                        />
                        <div className="flex items-center gap-3 flex-1 min-w-0">
                          <div className="text-xs font-semibold truncate">
                            {a.name || String(a.id).split("-").slice(1).join("-") || a.id}
                          </div>
                          {a.building ? (
                            <div className="badge badge-ghost badge-xs shrink-0">{a.building}</div>
                          ) : null}
                          <div className="text-xs opacity-70 truncate">{a.location || ""}</div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          className="btn btn-xs btn-warning"
                          onClick={() => handlePrintQr([a])}
                          type="button"
                        >
                          QR
                        </button>
                        <button className="btn btn-xs btn-ghost" onClick={() => window.open(`/FilterInfo/${a.id}`, "_blank")} type="button">
                          Open
                        </button>
                        <button
                          className="btn btn-xs btn-error btn-outline"
                          onClick={() => askDeleteAhus([a])}
                          type="button"
                          disabled={deleting}
                        >
                          Delete
                        </button>
                      </div>
                    </div>

                    {/* Always visible filters table */}
                    <div className="p-2">
                      {/* Pass the global filters down (AdminFilterEditorInline can ignore or use it) */}
                      <AdminFilterEditorInline 
                        ref={setEditorRef(a.id)}
                        ahuId={a.id} 
                        isOpen={true} 
                        globalFilters={globalFilters}
                        ahuNotes={a.notes}
                        preloadedFilters={preloadedFiltersByAhu[String(a.id)]}
                        onSelectionChange={(selectedObjs, meta) => handleFilterSelection(a.id, selectedObjs, meta)}
                      />
                    </div>
                  </div>
                );
              })}

              {filtered.length === 0 && <div className="text-center py-8 opacity-70">No AHUs found</div>}
              {filtered.length > visibleAhus && (
                <div className="text-center py-2">
                  <button
                    className="btn btn-xs"
                    onClick={() => setVisibleAhus((v) => v + 50)}
                    type="button"
                  >
                    Show more AHUs ({Math.min(filtered.length - visibleAhus, 50)})
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>

      <SurveyImportModal
        open={showImport}
        onClose={() => setShowImport(false)}
        hospitals={hospitals}
        selectedHospitalKey={selectedHospitalKey}
        onImported={refreshData}
      />

      {/* Add AHU modal */}
      {showAddAhu && (
        <div className="fixed inset-0 flex items-center justify-center bg-black/40">
          <div className="bg-base-100 border p-4 rounded-lg w-[min(24rem,calc(100vw-1.5rem))]">
            <div className="flex items-center justify-between mb-3">
              <div className="font-semibold">Add AHU</div>
              <div className="flex gap-2">
                <button className="btn btn-sm" onClick={() => setShowAddAhu(false)} type="button">Close</button>
              </div>
            </div>
            <div className="space-y-2">
              <div>
                <label className="label"><span className="label-text">Hospital</span></label>
                <select className="select select-sm select-bordered w-full" value={newAhuHospital || ""} onChange={(e) => setNewAhuHospital(e.target.value)}>
                  <option value="">Select hospital</option>
                  {hospitals.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </div>
              <div>
                <label className="label"><span className="label-text">Building (optional)</span></label>
                <input className="input input-sm input-bordered w-full" value={newAhuBuilding || ""} onChange={(e) => setNewAhuBuilding(e.target.value)} />
              </div>
              <div>
                <label className="label"><span className="label-text">Name</span></label>
                <input className="input input-sm input-bordered w-full" value={newAhuName || ""} onChange={(e) => setNewAhuName(e.target.value)} />
              </div>
              <div>
                <label className="label"><span className="label-text">Location</span></label>
                <input className="input input-sm input-bordered w-full" value={newAhuLocation || ""} onChange={(e) => setNewAhuLocation(e.target.value)} />
              </div>
              <div>
                <label className="label"><span className="label-text">Notes</span></label>
                <input className="input input-sm input-bordered w-full" value={newAhuNotes || ""} onChange={(e) => setNewAhuNotes(e.target.value)} />
              </div>
              <div className="flex justify-end">
                <button className="btn btn-sm btn-primary" onClick={async () => {
                  // basic validation
                  if (!newAhuHospital) return alert('Please select a hospital');
                  try {
                    const payload = {
                      hospital_id: Number(newAhuHospital),
                      name: newAhuName || undefined,
                      location: newAhuLocation || undefined,
                      notes: newAhuNotes || undefined,
                    };
                    // include building if numeric id provided or as name (backend will ignore non-numeric)
                    if (newAhuBuilding) payload.building_id = isNaN(Number(newAhuBuilding)) ? undefined : Number(newAhuBuilding);

                    const res = await API.post('/admin/ahus', payload);
                    alert('AHU created: ' + (res.data && res.data.id));
                    setShowAddAhu(false);
                    // clear form
                    setNewAhuHospital(null); setNewAhuBuilding(''); setNewAhuName(''); setNewAhuLocation(''); setNewAhuNotes('');
                    // refresh list
                    await refreshData();
                  } catch (err) {
                    console.error('Create AHU failed', err);
                    alert('Failed to create AHU');
                  }
                }} type="button">Create</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete selected filter line items */}
      {deleteConfirm?.filters?.length ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-base-100 border p-4 rounded-lg w-[28rem] max-w-[95vw]">
            <div className="font-semibold mb-2">
              Delete {deleteConfirm.filters.length === 1 ? "this line item" : `${deleteConfirm.filters.length} line items`}?
            </div>
            <p className="text-sm opacity-80 mb-3">
              Only the checked filter rows are removed. The AHU stays. This cannot be undone.
            </p>
            <ul className="text-sm bg-base-200 rounded-md p-2 mb-4 max-h-40 overflow-auto space-y-1">
              {deleteConfirm.filters.slice(0, 12).map((f) => (
                <li key={f.id} className="truncate">
                  <span className="font-medium">{f.ahu_name}</span>
                  <span className="opacity-70"> · {f.phase || "Filter"}</span>
                  {f.part_number ? <span className="opacity-60"> · {f.part_number}</span> : null}
                  {f.size ? <span className="opacity-60"> · {f.size}</span> : null}
                </li>
              ))}
              {deleteConfirm.filters.length > 12 ? (
                <li className="opacity-70">and {deleteConfirm.filters.length - 12} more</li>
              ) : null}
            </ul>
            <div className="flex justify-end gap-2">
              <button
                className="btn btn-sm"
                type="button"
                disabled={deleting}
                onClick={() => setDeleteConfirm(null)}
              >
                Cancel
              </button>
              <button
                className="btn btn-sm btn-error"
                type="button"
                disabled={deleting}
                onClick={confirmDeleteFilters}
              >
                {deleting
                  ? "Deleting…"
                  : deleteConfirm.filters.length === 1
                    ? "Delete line item"
                    : `Delete ${deleteConfirm.filters.length} line items`}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Delete AHU confirm */}
      {deleteConfirm?.ahus?.length ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-base-100 border p-4 rounded-lg w-[28rem] max-w-[95vw]">
            <div className="font-semibold mb-2">
              Delete {deleteConfirm.ahus.length === 1 ? "this AHU" : `${deleteConfirm.ahus.length} AHUs`}?
            </div>
            <p className="text-sm opacity-80 mb-3">
              This removes the unit{deleteConfirm.ahus.length === 1 ? "" : "s"} and every filter on
              {deleteConfirm.ahus.length === 1 ? " it" : " them"} from the dashboard. Job history on
              those units is removed too. This cannot be undone.
            </p>
            <ul className="text-sm bg-base-200 rounded-md p-2 mb-4 max-h-40 overflow-auto space-y-1">
              {deleteConfirm.ahus.slice(0, 12).map((a) => (
                <li key={a.id} className="truncate">
                  <span className="font-medium">{a.name || a.id}</span>
                  {a.building ? <span className="opacity-70"> · {a.building}</span> : null}
                  <span className="opacity-60"> · QR {a.id}</span>
                </li>
              ))}
              {deleteConfirm.ahus.length > 12 ? (
                <li className="opacity-70">and {deleteConfirm.ahus.length - 12} more</li>
              ) : null}
            </ul>
            <div className="flex justify-end gap-2">
              <button
                className="btn btn-sm"
                type="button"
                disabled={deleting}
                onClick={() => setDeleteConfirm(null)}
              >
                Cancel
              </button>
              <button
                className="btn btn-sm btn-error"
                type="button"
                disabled={deleting}
                onClick={confirmDeleteAhus}
              >
                {deleting
                  ? "Deleting…"
                  : deleteConfirm.ahus.length === 1
                    ? "Delete AHU"
                    : `Delete ${deleteConfirm.ahus.length} AHUs`}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {manualSelectionCount > 0 && (
        <div className="fixed bottom-20 lg:bottom-4 left-1/2 -translate-x-1/2 z-40 bg-base-100 border border-base-300 shadow-lg rounded-lg px-4 py-2 flex flex-wrap items-center gap-3 max-w-[calc(100%-1rem)]">
          <div className="text-sm">
            <span className="font-semibold">{manualSelectionCount}</span> filter
            {manualSelectionCount === 1 ? "" : "s"} selected
          </div>
          <button className="btn btn-sm btn-accent" type="button" onClick={copySelectionForQb}>
            Copy for QuickBooks
          </button>
          <button
            className="btn btn-sm btn-outline"
            type="button"
            onClick={() => handleManualReviewOpen(filtersByAhuFromChecks())}
          >
            Review
          </button>
          <button
            className="btn btn-sm btn-error"
            type="button"
            disabled={deleting}
            onClick={() => askDeleteFilters(selectedFilterRows)}
          >
            Delete selected
          </button>
        </div>
      )}

      <SupervisorSignoff open={showSignoff} onClose={() => setShowSignoff(false)} hospitals={hospitals} ahus={ahus} />

      <PackingSlipReviewModal
        open={!!manualReviewData}
        onClose={() => setManualReviewData(null)}
        filtersByAhu={manualReviewData || {}}
        sourceLabel="manual checkbox selection"
        onCopied={setQbCopyResult}
        onSuccess={() => {
          setManualReviewData(null);
        }}
      />

      <QbCopyResultModal result={qbCopyResult} onClose={setQbCopyResult} />

      <QrLabelPrintModal
        open={qrPrint.open}
        labels={qrPrint.labels}
        title={qrPrint.title}
        loading={qrPrint.loading}
        error={qrPrint.error}
        onClose={() => setQrPrint((s) => ({ ...s, open: false }))}
      />
    </div>
  );
}

export default AdminAHUs;