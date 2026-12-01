// adminInlineEditor.jsx
import { useEffect, useMemo, useState, useRef, useImperativeHandle, forwardRef, useCallback } from "react";
import { API } from "../../api/api";
import { parseIsoToDate, formatDate } from "../../utils/dates";
import { selectableFilters, selectionMeta } from "../../utils/filterSelection";
import { frequencyColor as getFrequencyColor } from "../../utils/frequencyColors";

const FREQUENCY_OPTIONS = [
  { label: "30 Days", value: 30, short: "30d" },
  { label: "60 Days", value: 60, short: "60d" },
  { label: "90 Days", value: 90, short: "90d" },
  { label: "180 Days", value: 180, short: "180d" },
  { label: "365 Days", value: 365, short: "365d" },
  { label: "18 Months", value: 540, short: "18mo" },
  { label: "2 Years", value: 730, short: "2yr" },
  { label: "3 Years", value: 1095, short: "3yr" },
];

function frequencySelectValue(days) {
  const n = Number(days);
  return Number.isFinite(n) && n > 0 ? String(n) : "";
}

function knownFrequencyOption(days) {
  const n = Number(days);
  return FREQUENCY_OPTIONS.find((opt) => opt.value === n) || null;
}

const QB_PRICE_VISIBLE_KEY = "adminShowQbPrice";

function readShowQbPrice() {
  try {
    return localStorage.getItem(QB_PRICE_VISIBLE_KEY) === "1";
  } catch {
    return false;
  }
}

const parseSize = (size) => {
  if (!size) return { h: "", w: "", d: "" };
  const [h, w, d] = String(size).split("x");
  return { h: h || "", w: w || "", d: d || "" };
};

const buildSize = ({ h, w, d }) => {
  if (!h || !w || !d) return "";
  return `${h}x${w}x${d}`;
};

function patchFilterRow(f, field, value) {
  if (field.startsWith("size.")) {
    const key = field.split(".")[1];
    const newSizeParts = { ...f.sizeParts, [key]: value };
    return { ...f, sizeParts: newSizeParts, size: buildSize(newSizeParts), _dirty: true };
  }
  return { ...f, [field]: value, _dirty: true };
}

function filterSnapshot(filter, invoice) {
  return JSON.stringify({
    phase: filter.phase || "",
    part_number: filter.part_number || "",
    size: filter.size || "",
    quantity: Number(filter.quantity) || 0,
    unit_price: filter.unit_price === "" || filter.unit_price == null ? null : String(filter.unit_price),
    frequency_days: Number(filter.frequency_days) || 0,
    last_service_date: filter.last_service_date ? String(filter.last_service_date).slice(0, 10) : "",
    invoice: invoice || "",
  });
}

function commitOnEnter(e) {
  if (e.key !== "Enter") return;
  e.preventDefault();
  e.currentTarget.blur();
}

const startOfDay = (d) => {
  const x = new Date(d instanceof Date ? d.getTime() : parseIsoToDate(d)?.getTime());
  x.setHours(0, 0, 0, 0);
  return x;
};

const computeNextDueDate = (f) => {
  if (!f?.last_service_date || !f?.frequency_days) return null;

  const last = parseIsoToDate(f.last_service_date);
  if (!last || Number.isNaN(last.getTime())) return null;

  const next = new Date(last.getTime());
  next.setDate(next.getDate() + Number(f.frequency_days));
  return next;
};

// Produce a local YYYY-MM-DD string for comparisons (avoid UTC shifts)
const toLocalIsoDate = (d) => {
  if (!d) return null;
  const dt = d instanceof Date ? d : parseIsoToDate(d);
  if (!dt || Number.isNaN(dt.getTime())) return null;
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const day = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

const getRowStatus = (f) => {
  if (f?._inactive) {
    return { key: "inactive", label: "Inactive" };
  }

  const nextDue = computeNextDueDate(f);
  if (!nextDue) {
    return { key: "pending", label: "Pending" };
  }

  const today = startOfDay(new Date());
  const due = startOfDay(nextDue);
  const diffDays = Math.ceil((due - today) / (1000 * 60 * 60 * 24));

  if (diffDays < 0) {
    return { key: "overdue", label: `Overdue (${Math.abs(diffDays)}d)` };
  }
  if (diffDays <= 14) {
    return { key: "dueSoon", label: `Due Soon (${diffDays}d)` };
  }
  return { key: "ok", label: `OK (${diffDays}d)` };
};

/** Expected changeouts per year from frequency (90→4, 30→12, 60→6, …). */
const yearlyChangeouts = (freqDays) => {
  const days = Number(freqDays);
  if (!days || days <= 0) return 4;
  return Math.max(1, Math.round(365 / days));
};

const changeoutsLeftLabel = (f) => {
  if (f?._inactive || f?.is_active === false) return "—";
  const perYear = yearlyChangeouts(f.frequency_days);
  const completed = Number(f.changeouts_completed) || 0;
  const left = Math.max(0, perYear - completed);
  return `${left}/${perYear} left`;
};

function mapFetchedFilters(rows) {
  return (Array.isArray(rows) ? rows : []).map((f) => ({
    ...f,
    sizeParts: parseSize(f.size),
    _inactive: f.is_active === false,
  }));
}

function AdminFilterEditorInline({ ahuId, isOpen, globalFilters, onSelectionChange, ahuNotes = null, preloadedFilters }, ref) {
  const [filters, setFilters] = useState([]);
  const [filterInvoices, setFilterInvoices] = useState({});

  // localStorage key per-AHU for client-side persistence when server-save fails
  const localInvoicesKey = `filterInvoices:ahu:${ahuId}`;

  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedFilters, setSelectedFilters] = useState(new Set());
  const [confirmAction, setConfirmAction] = useState(null);
  const [toast, setToast] = useState(null);
  const filtersRef = useRef([]);
  const pendingSelectAll = useRef(null);
  const skipPreloadRef = useRef(false);
  const invoicesRef = useRef({});
  const lastSavedRef = useRef({});
  const savingRef = useRef(new Set());
  const pendingCommitRef = useRef(new Set());
  // QuickBooks Pull modal state (mocked integration)
  const [qbOpen, setQbOpen] = useState(false);
  const [qbRef, setQbRef] = useState("");
  const [qbLoading, setQbLoading] = useState(false);
  const [qbSo, setQbSo] = useState(null);
  const [qbSelected, setQbSelected] = useState({});
  const [showQbPrice, setShowQbPrice] = useState(readShowQbPrice);

  const showToast = (message, type = "info") => {
    setToast({ message, type });
    window.clearTimeout(showToast._t);
    showToast._t = window.setTimeout(() => setToast(null), 3000);
  };

  // QuickBooks Pull helpers (mocked Conductor endpoints)
  const fetchQBSalesOrder = async (ref) => {
    if (!ref) return;
    setQbLoading(true);
    try {
      const res = await API.get(`/qbd/sales_order`, { params: { ref } });
      setQbSo(res.data?.data || null);
      setQbSelected({});
    } catch (err) {
      console.error("QB fetch error", err);
      // If backend returns 404 or any error while in mock/demo mode,
      // fall back to a client-side mock so the UI remains usable.
      showToast("QuickBooks fetch failed; loading mock data.", "warning");

      try {
        // Build a sensible mock sales order from current filters so users
        // can check/select the filter lines without a real backend.
        const mock = {
          id: `mock-${ref || Date.now()}`,
          customer_id: `mock-cust-${ref || Date.now()}`,
          customer_name: `Mock Customer ${ref || "(demo)"}`,
          lines: (filters || []).map((f) => ({
            id: `mock-line-${f.id}`,
            item_name: f.part_number || `Filter ${f.id}`,
            quantity: Number(f.quantity) || 1,
            balance_remaining: Number(f.quantity) || 0,
          })),
        };

        setQbSo(mock);
        setQbSelected({});
      } catch (e) {
        // if building mock fails, clear state but keep the toast
        setQbSo(null);
      }
    } finally {
      setQbLoading(false);
    }
  };

  const toggleQbLine = (lineId) => {
    setQbSelected((prev) => {
      const copy = { ...prev };
      if (copy[lineId]) delete copy[lineId];
      else copy[lineId] = { qty: 4 };
      return copy;
    });
  };

  const setQbQty = (lineId, qty) => {
    setQbSelected((prev) => ({ ...prev, [lineId]: { qty: Number(qty) || 0 } }));
  };

  const createQbInvoice = async () => {
    if (!qbSo) return;
    const lines = Object.entries(qbSelected)
      .filter(([, v]) => v && v.qty > 0)
      .map(([line_id, v]) => ({ sales_order_line_id: line_id, quantity: v.qty }));
    if (!lines.length) return showToast("Select at least one line.", "warning");

    const payload = {
      customer_id: qbSo.customer_id,
      sales_order_id: qbSo.id,
      lines,
      fob: "UPS GROUND",
    };

    try {
      setQbLoading(true);
      const res = await API.post(`/qbd/create_invoice`, payload);
      const data = res.data?.data;
      showToast(`Created invoice ${data?.ref_number || data?.id}`, "success");
      // Persist invoice ref to local filterInvoices map keyed by first selected filter (optional)
      // Close modal and clear state
      setQbOpen(false);
      setQbSo(null);
      setQbRef("");
      setQbSelected({});
    } catch (err) {
      console.error("QB create error", err);
      showToast("Failed to create invoice.", "error");
    } finally {
      setQbLoading(false);
    }
  };

  const toggleSelectAllQb = (checked) => {
    if (!qbSo || !Array.isArray(qbSo.lines)) return;
    if (checked) {
      const all = {};
      for (const line of qbSo.lines) {
        all[line.id] = { qty: Number(line.quantity) || 1 };
      }
      setQbSelected(all);
    } else {
      setQbSelected({});
    }
  };

  useEffect(() => {
    setFilters([]);
    setLoaded(false);
    setLoading(false);
    setConfirmAction(null);
    setSelectedFilters(new Set());
    pendingSelectAll.current = null;
    skipPreloadRef.current = false;
    lastSavedRef.current = {};
    savingRef.current = new Set();
    pendingCommitRef.current = new Set();
  }, [ahuId]);

  filtersRef.current = filters;
  invoicesRef.current = filterInvoices;

  const reportSelection = useCallback((newSet, sourceFilters = filtersRef.current) => {
    if (!onSelectionChange) return;
    const meta = selectionMeta(sourceFilters, newSet);
    onSelectionChange(meta.selected, meta);
  }, [onSelectionChange]);

  useEffect(() => {
    if (!selectedFilters.size) return;
    reportSelection(selectedFilters, filters);
    // Only re-run when filter fields change so parent state updates do not loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  const applySelection = useCallback((selectAll) => {
    const source = filtersRef.current;
    const nextSet = selectAll
      ? new Set(selectableFilters(source).map((f) => f.id))
      : new Set();
    setSelectedFilters(nextSet);
    reportSelection(nextSet, source);
  }, [reportSelection]);

  useImperativeHandle(ref, () => ({
    selectAllActive() {
      if (!loaded) {
        pendingSelectAll.current = true;
        return;
      }
      applySelection(true);
    },
    clearAll() {
      if (!loaded) {
        pendingSelectAll.current = false;
        return;
      }
      applySelection(false);
    },
  }), [loaded, applySelection]);

  useEffect(() => {
    if (!loaded || pendingSelectAll.current == null) return;
    const want = pendingSelectAll.current;
    pendingSelectAll.current = null;
    applySelection(want);
  }, [loaded, applySelection]);

  useEffect(() => {
    if (!isOpen || loaded) return;

    const applyFetched = async (fetchedRows, { augmentFromJobs = false } = {}) => {
      const fetched = mapFetchedFilters(fetchedRows);

      if (augmentFromJobs) {
        try {
          const needsJobs = fetched.some((ff) => !ff.last_service_date);
          if (needsJobs) {
            const jobsRes = await API.get(`/admin/jobs?ahu_id=${ahuId}`);
            const jobs = Array.isArray(jobsRes.data) ? jobsRes.data : [];

            const lastByFilter = {};
            for (const job of jobs) {
              if (String(job.ahu_id) !== String(ahuId)) continue;
              if (!job.filters || !Array.isArray(job.filters)) continue;
              const completedAt = job.completed_at;
              for (const jf of job.filters) {
                const fid = jf.filter_id || jf.id || jf.filterId;
                if (!fid) continue;
                if (jf.is_completed) {
                  if (!lastByFilter[fid] || new Date(completedAt) > new Date(lastByFilter[fid])) {
                    lastByFilter[fid] = completedAt;
                  }
                }
              }
            }

            for (const f of fetched) {
              const candidate = lastByFilter[f.id];
              if (candidate) f.last_service_date = candidate;
            }
          }
        } catch (e) {
          console.warn("Could not augment filter last_service_date from jobs:", e);
        }
      }

      setFilters(fetched);
      for (const f of fetched) {
        lastSavedRef.current[f.id] = filterSnapshot(f, invoicesRef.current[f.id]);
      }
      try {
        if (ahuNotes !== null) {
          const notes = ahuNotes || "";
          const m = notes.match(/FILTER_INVOICES_JSON::(\{.*\})/);
          if (m) {
            try {
              const parsed = JSON.parse(m[1]);
              let local = {};
              try {
                const raw = localStorage.getItem(localInvoicesKey);
                if (raw) local = JSON.parse(raw) || {};
              } catch (e) {
                local = {};
              }
              setFilterInvoices({ ...(parsed || {}), ...local });
            } catch (e) {
              // ignore parse errors
            }
          } else {
            try {
              const raw = localStorage.getItem(localInvoicesKey);
              setFilterInvoices(raw ? JSON.parse(raw) : {});
            } catch (e) {
              setFilterInvoices({});
            }
          }
        } else {
          const ahuRes = await API.get(`/ahu/qr/${ahuId}`);
          const ahuData = ahuRes?.data || {};
          if (ahuData.not_found) {
            try {
              const raw = localStorage.getItem(localInvoicesKey);
              setFilterInvoices(raw ? JSON.parse(raw) : {});
            } catch (e) {
              setFilterInvoices({});
            }
          } else {
            const notes = ahuData.notes || "";
            const m = notes.match(/FILTER_INVOICES_JSON::(\{.*\})/);
            if (m) {
              try {
                const parsed = JSON.parse(m[1]);
                let local = {};
                try {
                  const raw = localStorage.getItem(localInvoicesKey);
                  if (raw) local = JSON.parse(raw) || {};
                } catch (e) {
                  local = {};
                }
                setFilterInvoices({ ...(parsed || {}), ...local });
              } catch (e) {
                // ignore parse errors
              }
            } else {
              try {
                const raw = localStorage.getItem(localInvoicesKey);
                setFilterInvoices(raw ? JSON.parse(raw) : {});
              } catch (e) {
                setFilterInvoices({});
              }
            }
          }
        }
      } catch (e) {
        try {
          const raw = localStorage.getItem(localInvoicesKey);
          setFilterInvoices(raw ? JSON.parse(raw) : {});
        } catch (err) {
          setFilterInvoices({});
        }
      }
      setLoaded(true);
    };

    const loadFromApi = async () => {
      setLoading(true);
      try {
        const res = await API.get(`/admin/ahus/${ahuId}/filters?include_inactive=1`);
        await applyFetched(res.data, { augmentFromJobs: true });
      } catch (e) {
        console.error("Error loading filters:", e);
        showToast("Failed to load filters.", "error");
      } finally {
        setLoading(false);
      }
    };

    if (!skipPreloadRef.current && preloadedFilters === undefined) {
      setLoading(true);
      return;
    }

    if (!skipPreloadRef.current && Array.isArray(preloadedFilters)) {
      setLoading(true);
      applyFetched(preloadedFilters, { augmentFromJobs: false }).finally(() => {
        setLoading(false);
      });
      return;
    }

    loadFromApi();
  }, [ahuId, isOpen, loaded, preloadedFilters, ahuNotes, localInvoicesKey]);

  // 1. Updated Persistence Effect
  // This ensures that every time 'filterInvoices' state changes, 
  // it's burned into the browser's memory.
  useEffect(() => {
    if (ahuId && Object.keys(filterInvoices).length > 0) {
      try {
        localStorage.setItem(localInvoicesKey, JSON.stringify(filterInvoices));
      } catch (e) {
        console.error("Storage error:", e);
      }
    }
  }, [filterInvoices, localInvoicesKey]);

  const updateFilter = (id, field, value) => {
    setFilters((prev) =>
      prev.map((f) => (f.id !== id ? f : patchFilterRow(f, field, value)))
    );
  };

  const commitRow = async (id, override) => {
    if (override) {
      filtersRef.current = filtersRef.current.map((row) => (row.id === id ? override : row));
    }
    const current = override || filtersRef.current.find((row) => row.id === id);
    if (!current || current._inactive) return;
    if (savingRef.current.has(id)) {
      pendingCommitRef.current.add(id);
      return;
    }

    const invoice = invoicesRef.current[id] || "";
    const snap = filterSnapshot(current, invoice);
    if (lastSavedRef.current[id] === snap) return;
    if (current._isNew && !current._dirty) return;

    savingRef.current.add(id);
    try {
      if (current._isNew) {
        await saveNew(current);
        pendingCommitRef.current.delete(id);
      } else {
        await saveFilter(current, { quiet: true });
      }
      lastSavedRef.current[id] = snap;
    } catch (err) {
      console.error("Filter autosave error:", err);
    } finally {
      savingRef.current.delete(id);
      if (pendingCommitRef.current.has(id)) {
        pendingCommitRef.current.delete(id);
        commitRow(id);
      }
    }
  };

  const setInactiveUI = (id, inactive) => {
    setFilters((prev) =>
      prev.map((f) =>
        f.id === id ? { ...f, _inactive: inactive, is_active: !inactive } : f
      )
    );
  };

  const saveFilter = async (filter, { quiet = false } = {}) => {
    const payload = {
      phase: filter.phase,
      part_number: filter.part_number,
      size: filter.size,
      quantity: Number(filter.quantity),
      unit_price: filter.unit_price === "" || filter.unit_price == null ? null : filter.unit_price,
      frequency_days: Number(filter.frequency_days),
      last_service_date: filter.last_service_date ? toLocalIsoDate(filter.last_service_date) : null,
    };
    try {
      await API.put(`/admin/filters/${filter.id}`, payload);

      const currentInvoice = invoicesRef.current[filter.id];

      await API.patch(`/admin/ahus/${ahuId}`, { filter_invoices: { [filter.id]: currentInvoice } });
      if (!quiet) showToast("Filter updated.", "success");
    } catch (err) {
      console.error("Failed to save filter:", err);
      showToast("Failed to save filter.", "error");
      throw err;
    }

  };



  const saveNew = async (filter) => {
    const payload = {
      phase: filter.phase,
      part_number: filter.part_number,
      size: filter.size,
      quantity: Number(filter.quantity),
      unit_price: filter.unit_price === "" || filter.unit_price == null ? null : filter.unit_price,
      frequency_days: Number(filter.frequency_days),
      last_service_date: filter.last_service_date ? toLocalIsoDate(filter.last_service_date) : null,
    };

    try {
      const res = await API.post(`/admin/ahus/${ahuId}/filters`, payload);
      const newId = res?.data?.id; // The real ID from the DB

      // Get the invoice typed into the temp row
      const tmpInv = invoicesRef.current[filter.id];

      if (newId && tmpInv) {
        // Send the invoice to the DB using the NEW real ID
        await API.patch(`/admin/ahus/${ahuId}`, {
          filter_invoices: { [newId]: tmpInv }
        });

        // Clean up local state: move invoice from temp ID to real ID
        setFilterInvoices((prev) => {
          const copy = { ...prev };
          delete copy[filter.id];
          copy[newId] = tmpInv;
          return copy;
        });
      }

      showToast("Filter added and saved!", "success");
      skipPreloadRef.current = true;
      setLoaded(false); // Reload to get fresh data from DB
    } catch (err) {
      showToast("Error adding filter.", "error");
      throw err;
    }
  };

  const addFilter = () => {
    setFilters((prev) => [
      ...prev,
      {
        id: `new-${Date.now()}`,
        phase: "",
        part_number: "",
        size: "",
        sizeParts: { h: "", w: "", d: "" },
        quantity: 1,
        unit_price: "",
        frequency_days: 90,
        is_active: true,
        _inactive: false,
        _isNew: true,
      },
    ]);
    showToast("New filter row added. It saves when you leave a cell.", "success");
  };

  const deactivateFilter = async (filter) => {
    if (!filter) return;

    if (String(filter.id).startsWith("new-")) {
      setFilters((prev) => prev.filter((x) => x.id !== filter.id));
      showToast("Unsaved filter removed.", "info");
      return;
    }

    await API.patch(`/admin/filters/${filter.id}/deactivate`);
    setInactiveUI(filter.id, true);
    showToast("Filter deactivated.", "success");
  };

  const reactivateFilter = async (filter) => {
    if (!filter) return;

    await API.patch(`/admin/filters/${filter.id}/reactivate`);
    setInactiveUI(filter.id, false);
    showToast("Filter reactivated.", "success");
  };

  const toggleFilterSelection = (filterId) => {
    setSelectedFilters((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(filterId)) {
        newSet.delete(filterId);
      } else {
        newSet.add(filterId);
      }
      reportSelection(newSet);
      return newSet;
    });
  };

  const activeCount = useMemo(
    () => filters.filter((f) => !f._inactive).length,
    [filters]
  );

  const filteredFilters = useMemo(() => {
    if (!globalFilters) return filters;

    return filters.filter((f) => {
      if (globalFilters.frequency !== "all") {
        const selectedFreq = Number(globalFilters.frequency);
        if (Number(f.frequency_days) !== selectedFreq) return false;
      }

      if (globalFilters.status !== "all") {
        const status = getRowStatus(f);
        const statusMap = {
          ok: "ok",
          due_soon: "dueSoon",
          overdue: "overdue",
          pending: "pending",
          inactive: "inactive",
        };
        if (status.key !== statusMap[globalFilters.status]) return false;
      }

      if (globalFilters.nextFrom || globalFilters.nextTo) {
        const nextDue = computeNextDueDate(f);
        if (!nextDue) {
          if (globalFilters.status !== "pending") return false;
        } else {
          const nextDueStr = toLocalIsoDate(nextDue);
          if (globalFilters.nextFrom && nextDueStr < globalFilters.nextFrom)
            return false;
          if (globalFilters.nextTo && nextDueStr > globalFilters.nextTo)
            return false;
        }
      }

      return true;
    });
  }, [filters, globalFilters]);

  const filteredActiveCount = useMemo(
    () => filteredFilters.filter((f) => !f._inactive).length,
    [filteredFilters]
  );

  if (!isOpen) return null;

  return (
    <div className="bg-base-50">

      {/* Header with counts and action buttons */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
        <div className="text-xs opacity-70">
          <span className="font-semibold">{filteredActiveCount}</span> active
          <span className="ml-2 opacity-50">/ {filteredFilters.length} shown</span>
          {filteredFilters.length !== filters.length && (
            <span className="ml-2 text-warning">({filters.length} total)</span>
          )}
        </div>

        <div className="flex gap-1">
          <button
            type="button"
            className={`btn btn-xs ${showQbPrice ? "btn-accent" : "btn-ghost"}`}
            title="Show the QuickBooks price column. It stays hidden from technician screens."
            onClick={() => {
              const next = !showQbPrice;
              setShowQbPrice(next);
              try {
                localStorage.setItem(QB_PRICE_VISIBLE_KEY, next ? "1" : "0");
              } catch {
                /* ignore */
              }
            }}
          >
            {showQbPrice ? "Hide price" : "Price (QB)"}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={addFilter}
          >
            + Add
          </button>
          <button
            type="button"
            className="btn btn-xs btn-outline"
            onClick={() => setQbOpen(true)}
          >
            QuickBooks Pull
          </button>
        </div>
      </div>

      {loading ? (
        <div className="py-4 text-center">
          <span className="loading loading-spinner loading-sm"></span>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="table table-xs w-full">
            <thead>
              <tr className="text-xs">
                <th className="px-1">✓</th>
                <th className="px-1">Phase</th>
                <th className="px-1">Part #</th>
                <th className="px-1">Size (inches)</th>
                <th className="px-1">Quantity</th>
                {showQbPrice ? <th className="px-1">Price</th> : null}
                <th className="px-1">Frequency</th>
                <th className="px-1">Changeouts</th>
                <th className="px-1">Replaced</th>
                <th className="px-1">Next</th>
                <th className="px-1">Status</th>
                <th className="px-1">Previous Invoice</th>
                <th className="px-1">Remove</th>
              </tr>
            </thead>

            <tbody>
              {filteredFilters.map((f) => {
                const st = getRowStatus(f);
                const nextDue = computeNextDueDate(f);

                const rowClass = f._inactive
                  ? "opacity-40 italic"
                  : st.key === "overdue"
                    ? "bg-error/15 border-l-4 border-l-error"
                    : st.key === "dueSoon"
                      ? "bg-warning/10 border-l-4 border-l-warning"
                      : f._isNew
                        ? "bg-primary/5"
                        : "";

                const freqColor = getFrequencyColor(f.frequency_days);
                const rowStyle = {};
                if (
                  !f._inactive &&
                  st.key !== "overdue" &&
                  st.key !== "dueSoon" &&
                  freqColor
                ) {
                  rowStyle.backgroundColor = freqColor;
                }

                return (
                  <tr key={f.id} className={rowClass} style={rowStyle}>
                    <td className="px-1 py-0.5">
                      <input
                        type="checkbox"
                        className="checkbox checkbox-xs"
                        disabled={f._inactive}
                        checked={selectedFilters.has(f.id)}
                        onChange={() => toggleFilterSelection(f.id, f)}
                      />
                    </td>

                    <td className="px-1 py-0.5">
                      <input
                        className="input input-xs input-bordered w-24 min-w-[5.5rem]"
                        value={f.phase}
                        onChange={(e) =>
                          updateFilter(f.id, "phase", e.target.value)
                        }
                        onBlur={() => commitRow(f.id)}
                        onKeyDown={commitOnEnter}
                        disabled={f._inactive}
                      />
                    </td>

                    <td className="px-1 py-0.5">
                      <input
                        className="input input-xs input-bordered w-32"
                        value={f.part_number}
                        onChange={(e) =>
                          updateFilter(f.id, "part_number", e.target.value)
                        }
                        onBlur={() => commitRow(f.id)}
                        onKeyDown={commitOnEnter}
                        disabled={f._inactive}
                      />
                    </td>

                    <td className="px-1 py-0.5">
                      <div className="flex gap-0.5">
                        {["h", "w", "d"].map((dim) => (
                          <input
                            key={dim}
                            type="text"
                            placeholder={dim.toUpperCase()}
                            className="input input-xs input-bordered w-12 text-center"
                            value={f.sizeParts?.[dim] || ""}
                            disabled={f._inactive}
                            onChange={(e) =>
                              updateFilter(f.id, `size.${dim}`, e.target.value)
                            }
                            onBlur={() => commitRow(f.id)}
                            onKeyDown={commitOnEnter}
                          />
                        ))}
                      </div>
                    </td>

                    <td className="px-1 py-0.5">
                      <input
                        type="number"
                        inputMode="numeric"
                        className="input input-xs input-bordered admin-qty-input"
                        value={f.quantity}
                        disabled={f._inactive}
                        onChange={(e) =>
                          updateFilter(f.id, "quantity", e.target.value)
                        }
                        onBlur={() => commitRow(f.id)}
                        onKeyDown={commitOnEnter}
                      />
                    </td>

                    {showQbPrice ? (
                      <td className="px-1 py-0.5">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          placeholder="$"
                          className="input input-xs input-bordered w-16"
                          value={f.unit_price ?? ""}
                          disabled={f._inactive}
                          title="Copied into QuickBooks Rate when this row is selected"
                          onChange={(e) =>
                            updateFilter(f.id, "unit_price", e.target.value)
                          }
                          onBlur={() => commitRow(f.id)}
                          onKeyDown={commitOnEnter}
                        />
                      </td>
                    ) : null}

                    <td className="px-1 py-0.5">
                      <select
                        className="select select-xs select-bordered admin-freq-select"
                        value={frequencySelectValue(f.frequency_days)}
                        disabled={f._inactive}
                        onChange={(e) => {
                          const next = patchFilterRow(f, "frequency_days", Number(e.target.value));
                          setFilters((prev) => prev.map((row) => (row.id === f.id ? next : row)));
                          commitRow(f.id, next);
                        }}
                        onBlur={() => commitRow(f.id)}
                      >
                        {FREQUENCY_OPTIONS.map((opt) => (
                          <option key={opt.value} value={String(opt.value)}>
                            {opt.short}
                          </option>
                        ))}
                        {f.frequency_days && !knownFrequencyOption(f.frequency_days) ? (
                          <option value={frequencySelectValue(f.frequency_days)}>
                            {Number(f.frequency_days)}d
                          </option>
                        ) : null}
                      </select>
                    </td>

                    <td className="px-1 py-0.5">
                      <span
                        className={`text-xs tabular-nums whitespace-nowrap ${
                          f._inactive ? "opacity-50" : "font-medium"
                        }`}
                        title={
                          f._inactive
                            ? "Inactive — excluded from changeout count"
                            : `${f.changeouts_completed || 0} completed this contract year`
                        }
                      >
                        {changeoutsLeftLabel(f)}
                      </span>
                    </td>

                    <td className="px-1 py-0.5 text-xs">
                      <input
                        type="date"
                        className="input input-xs input-bordered w-[9.5rem] min-w-[9.5rem] text-xs"
                        value={toLocalIsoDate(f.last_service_date) || ""}
                        disabled={f._inactive}
                        title={
                          Array.isArray(f.changeout_dates) && f.changeout_dates.length
                            ? `All changeouts: ${f.changeout_dates.join(", ")}`
                            : "Last replaced date"
                        }
                        onChange={(e) => {
                          const next = patchFilterRow(f, "last_service_date", e.target.value);
                          setFilters((prev) => prev.map((row) => (row.id === f.id ? next : row)));
                          commitRow(f.id, next);
                        }}
                        onBlur={() => commitRow(f.id)}
                        onKeyDown={commitOnEnter}
                      />
                      {Array.isArray(f.changeout_dates) && f.changeout_dates.length > 1 ? (
                        <div className="text-[10px] opacity-60 whitespace-nowrap">
                          {f.changeout_dates.length} changeouts saved
                        </div>
                      ) : null}
                      {f.last_inspected_date ? (
                        <div
                          className="text-[10px] opacity-60 whitespace-nowrap"
                          title={
                            Array.isArray(f.inspect_dates) && f.inspect_dates.length
                              ? `Inspected: ${f.inspect_dates.join(", ")}`
                              : "Last inspected"
                          }
                        >
                          Insp. {toLocalIsoDate(f.last_inspected_date)}
                        </div>
                      ) : null}
                    </td>

                    <td className="px-1 py-0.5 text-xs">
                      {nextDue
                        ? formatDate(nextDue, "en-US", {
                          month: "2-digit",
                          day: "2-digit",
                          year: "numeric",
                        })
                        : "—"}
                    </td>

                    <td className="px-1 py-0.5">
                      {f._inactive ? (
                        <span className="badge badge-ghost badge-xs">
                          Inactive
                        </span>
                      ) : st.key === "overdue" ? (
                        <span className="badge badge-error badge-xs">
                          {st.label}
                        </span>
                      ) : st.key === "dueSoon" ? (
                        <span className="badge badge-warning badge-xs">
                          {st.label}
                        </span>
                      ) : st.key === "pending" ? (
                        <span className="badge badge-ghost badge-xs">
                          Pending
                        </span>
                      ) : (
                        <span className="badge badge-success badge-xs">
                          {st.label}
                        </span>
                      )}
                    </td>

                    <td className="px-1 py-0.5">
                      <input
                        type="text"
                        placeholder="Invoice #"
                        className="input input-xs input-bordered w-24"
                        // Display the value from state (which was loaded from localStorage)
                        value={filterInvoices[f.id] || ""}
                        disabled={f._inactive}
                        onChange={(e) => {
                          const val = e.target.value;
                          setFilterInvoices((prev) => {
                            const updated = { ...prev, [f.id]: val };
                            invoicesRef.current = updated;
                            localStorage.setItem(localInvoicesKey, JSON.stringify(updated));
                            return updated;
                          });
                        }}
                        onBlur={() => commitRow(f.id)}
                        onKeyDown={commitOnEnter}
                      />
                    </td>

                    <td className="px-1 py-0.5">
                      {!f._inactive ? (
                        <button
                          type="button"
                          className="btn btn-xs btn-warning"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmAction({ mode: "deactivate", filter: f });
                          }}
                        >
                          Deactivate
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-xs btn-success text-white"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmAction({ mode: "reactivate", filter: f });
                          }}
                        >
                          Reactivate
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}

              {filteredFilters.length === 0 && filters.length === 0 && (
                <tr>
                  <td colSpan={showQbPrice ? 13 : 12} className="text-center py-3 opacity-70 text-xs">
                    No filters for this AHU.
                  </td>
                </tr>
              )}

              {filteredFilters.length === 0 && filters.length > 0 && (
                <tr>
                  <td colSpan={showQbPrice ? 13 : 12} className="text-center py-3 opacity-70 text-xs">
                    No filters match the current filters. Clear filters to see all{" "}
                    {filters.length} filter(s).
                  </td>
                </tr>
              )}
            </tbody>
          </table>

        </div>
      )}

      {toast && (
        <div className="toast toast-center toast-middle z-9999">
          <div
            className={`alert text-xs ${toast.type === "success"
              ? "alert-success"
              : toast.type === "error"
                ? "alert-error"
                : toast.type === "warning"
                  ? "alert-warning"
                  : "alert-info"
              }`}
          >
            <span>{toast.message}</span>
          </div>
        </div>
      )}

      {/* QuickBooks Pull Modal (mocked) */}
      {qbOpen && (
        <dialog open className="modal">
          <div className="modal-box max-w-4xl">
            <div className="flex items-start justify-between">
              <h3 className="font-bold">QuickBooks Pull (Mock)</h3>
              <div className="flex items-center gap-2">
                <button
                  aria-label="Close QuickBooks Pull"
                  className="btn btn-ghost btn-sm"
                  onClick={() => { setQbOpen(false); setQbSo(null); setQbRef(""); setQbSelected({}); }}
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="flex gap-2 items-center my-3">
              <input
                className="input input-sm input-bordered w-64"
                placeholder="Enter SO / PO ref"
                value={qbRef}
                onChange={(e) => setQbRef(e.target.value)}
              />
              <button className="btn btn-sm" onClick={() => fetchQBSalesOrder(qbRef)} disabled={qbLoading}>
                {qbLoading ? "Loading..." : "Fetch"}
              </button>

              {/* Select all toggle for convenience (works even if no SO loaded) */}
              <div className="ml-4 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="checkbox checkbox-sm"
                  checked={qbSo && Array.isArray(qbSo.lines) && qbSo.lines.length > 0 && qbSo.lines.every((l) => !!qbSelected[l.id])}
                  onChange={(e) => toggleSelectAllQb(e.target.checked)}
                />
                <div className="opacity-70">Select all lines</div>
              </div>

              <div className="ml-auto text-sm opacity-60">Mock mode: no QuickBooks credentials required</div>
            </div>

            {qbSo ? (
              <div>
                <div className="text-sm mb-2">Order for <strong>{qbSo.customer_name}</strong></div>
                <div className="overflow-auto max-h-64 border rounded">
                  <table className="table table-xs w-full">
                    <thead>
                      <tr>
                        <th></th>
                        <th>Item</th>
                        <th>Total</th>
                        <th>Remaining</th>
                        <th>Qty</th>
                      </tr>
                    </thead>
                    <tbody>
                      {qbSo.lines.map((line) => (
                        <tr key={line.id}>
                          <td>
                            <input type="checkbox" className="checkbox checkbox-sm" checked={!!qbSelected[line.id]} onChange={() => toggleQbLine(line.id)} />
                          </td>
                          <td className="text-xs">{line.item_name}</td>
                          <td className="text-xs">{line.quantity}</td>
                          <td className="text-xs">{line.balance_remaining ?? line.quantity}</td>
                          <td>
                            <input type="number" className="input input-xs w-16" value={qbSelected[line.id]?.qty ?? 4} onChange={(e) => setQbQty(line.id, e.target.value)} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="modal-action mt-3">
                  <button className="btn btn-sm" onClick={() => { setQbOpen(false); setQbSo(null); setQbRef(""); setQbSelected({}); }}>Close</button>
                  <button className="btn btn-sm btn-primary" onClick={createQbInvoice} disabled={qbLoading}>Create Invoice</button>
                </div>
              </div>
            ) : (
              <div className="text-sm opacity-60">
                No order loaded.
                <div className="mt-3">
                  <button className="btn btn-sm" onClick={() => { setQbOpen(false); setQbSo(null); setQbRef(""); setQbSelected({}); }}>Close</button>
                </div>
              </div>
            )}
          </div>
        </dialog>
      )}

      {confirmAction && (
        <dialog open className="modal">
          <div className="modal-box">
            <h3 className="font-bold text-lg">
              {confirmAction.mode === "deactivate" ? (
                <span className="text-warning">Deactivate Filter</span>
              ) : (
                <span className="text-success">Reactivate Filter</span>
              )}
            </h3>

            <p className="py-3">
              {confirmAction.mode === "deactivate" ? (
                <>
                  Deactivate <strong>{confirmAction.filter.part_number}</strong>? It
                  will stay visible, but won't count for future schedules.
                </>
              ) : (
                <>
                  Reactivate <strong>{confirmAction.filter.part_number}</strong>? It
                  will count again for schedules.
                </>
              )}
            </p>

            <div className="modal-action">
              <button
                className="btn btn-outline"
                onClick={() => setConfirmAction(null)}
              >
                Cancel
              </button>

              <button
                className={
                  confirmAction.mode === "deactivate"
                    ? "btn btn-warning"
                    : "btn btn-success text-white"
                }
                onClick={async () => {
                  const { mode, filter } = confirmAction;
                  setConfirmAction(null);

                  try {
                    if (mode === "deactivate") await deactivateFilter(filter);
                    else await reactivateFilter(filter);
                  } catch (err) {
                    console.error(`${mode} error:`, err);
                    showToast(
                      `${mode} failed. Check server logs.`,
                      "error"
                    );
                  }
                }}
              >
                {confirmAction.mode === "deactivate"
                  ? "Yes, Deactivate"
                  : "Yes, Reactivate"}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </div>
  );
}

AdminFilterEditorInline.displayName = "AdminFilterEditorInline";

export default forwardRef(AdminFilterEditorInline);