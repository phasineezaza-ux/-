const API_URL = "https://script.google.com/macros/s/AKfycbzOBA9mcSagHYs-vfRofrS-apDXRKHoSGQ1cTV-dU7-OKymYPrThAeB37MWcvpCtO2v0A/exec";

const SET_TEMP = 90.0;
const UPPER_LIMIT = 90.5;
const LOWER_LIMIT = 89.5;

const SENSORS = [
  "T111", "T112", "T113", "T114",
  "T121", "T122", "T123", "T124",
  "T131", "T132", "T133", "T134",
  "T141", "T142", "T143", "T144"
];

const PALETTE = [
  "#0f62fe", "#8a3ffc", "#007d79", "#d97706",
  "#db2777", "#2563eb", "#059669", "#ea580c",
  "#7c3aed", "#0891b2", "#65a30d", "#dc2626",
  "#4f46e5", "#0d9488", "#ca8a04", "#e11d48"
];

const SENSOR_COLORS = Object.fromEntries(
  SENSORS.map((code, idx) => [code, PALETTE[idx % PALETTE.length]])
);

const REFRESH_MS = 30000;
const MAX_CHART_POINTS = 500;
const LOG_PAGE_SIZE = 200;

let logs = [];
let currentRows = [];
let selectedGroup = "ALL";
let selectedSensor = "ALL";
let followLatest = true;
let logLimit = LOG_PAGE_SIZE;
let chartInstance = null;
let lastSignature = "";
let isFetching = false;
let renderTimer = null;

const $ = (id) => document.getElementById(id);

function isNormal(val) {
  return val >= LOWER_LIMIT && val <= UPPER_LIMIT;
}

function formatDate(value) {
  const raw = String(value ?? "").trim();
  const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoDate) return `${isoDate[1]}-${isoDate[2]}-${isoDate[3]}`;

  const dateString = raw.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})/);
  if (dateString) {
    const months = {
      Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06",
      Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12"
    };
    const month = months[dateString[1]];
    if (month) return `${dateString[3]}-${month}-${dateString[2].padStart(2, "0")}`;
  }

  return raw;
}

function formatTime(value) {
  const raw = String(value ?? "").trim();
  const time = raw.match(/(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?(?=[.\sZ+-]|$)/);
  if (!time) return raw;

  const hour = time[1].padStart(2, "0");
  return `${hour}:${time[2]}${time[3] ? `:${time[3]}` : ""}`;
}

function normalizeRow(row) {
  const value = Number(row.Value);
  const date = formatDate(row.Date);
  let time = formatTime(row.Time);
  if (time.length === 5) time += ":00";
  const code = String(row.TempCode || "").trim();
  if (!Number.isFinite(value) || !code) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) return null;
  return { ...row, Value: value, TempCode: code, _date: date, _time: time, _key: `${date} ${time}` };
}

function setSyncStatus(state, text) {
  const el = $("syncStatus");
  if (!el) return;
  el.className = `badge-sync ${state}`;
  el.textContent = text;
}

function getAvailableSensors() {
  const fromLogs = [...new Set(logs.map((r) => r.TempCode))];
  const ordered = SENSORS.filter((c) => fromLogs.includes(c));
  const extra = fromLogs.filter((c) => !SENSORS.includes(c)).sort();
  return [...ordered, ...extra];
}

function getGroupSensors() {
  const avail = getAvailableSensors();
  const base = avail.length ? avail : SENSORS;
  if (selectedGroup === "ALL") return base;
  return base.filter((c) => c.startsWith(selectedGroup));
}

function getActiveSensors() {
  const groupList = getGroupSensors();
  if (selectedSensor !== "ALL" && groupList.includes(selectedSensor)) {
    return [selectedSensor];
  }
  return groupList;
}

function renderSensorSelect() {
  const select = $("sensorSelect");
  const groupList = getGroupSensors();
  if (selectedSensor !== "ALL" && !groupList.includes(selectedSensor)) {
    selectedSensor = "ALL";
  }

  select.innerHTML =
    `<option value="ALL">ทั้งหมดในกลุ่ม (${groupList.length})</option>` +
    groupList.map((code) => `<option value="${code}" ${code === selectedSensor ? "selected" : ""}>${code}</option>`).join("");
}

function latestDate() {
  return logs.length ? logs[logs.length - 1]._date : "";
}

function populateTimeInputs() {
  ["from", "to"].forEach((prefix) => {
    const hourSelect = $(`${prefix}Hour`);
    const minuteSelect = $(`${prefix}Minute`);

    for (let hour = 0; hour < 24; hour++) {
      const option = document.createElement("option");
      option.value = String(hour).padStart(2, "0");
      option.textContent = String(hour).padStart(2, "0");
      hourSelect.appendChild(option);
    }

    for (let minute = 0; minute < 60; minute++) {
      const option = document.createElement("option");
      option.value = String(minute).padStart(2, "0");
      option.textContent = String(minute).padStart(2, "0");
      minuteSelect.appendChild(option);
    }
  });

  $("fromHour").value = "00";
  $("fromMinute").value = "00";
  $("toHour").value = "23";
  $("toMinute").value = "59";
}

function readRange() {
  const date = $("selectedDate").value;
  if (!date) return { from: "", to: "" };

  return {
    from: `${date} ${$("fromHour").value}:${$("fromMinute").value}:00`,
    to: `${date} ${$("toHour").value}:${$("toMinute").value}:59`
  };
}

function lowerBound(key) {
  let lo = 0;
  let hi = logs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (logs[mid]._key < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(key) {
  let lo = 0;
  let hi = logs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (logs[mid]._key <= key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function getRangeRows() {
  const { from, to } = readRange();
  if (from && to && from > to) return { rows: [], invalid: true };
  const start = from ? lowerBound(from) : 0;
  const end = to ? upperBound(to) : logs.length;
  return { rows: logs.slice(start, end), invalid: false };
}

function updateRangeSummary(rows, invalid) {
  const el = $("rangeSummary");
  el.classList.toggle("warn", invalid);
  if (invalid) {
    el.textContent = "เวลาเริ่มต้องไม่เกินเวลาสิ้นสุด";
  } else if (!rows.length) {
    el.textContent = "ไม่มีข้อมูลในช่วงที่เลือก";
  } else {
    el.textContent = `${rows.length.toLocaleString()} แถว (${rows[0]._time.slice(0, 5)}–${rows[rows.length - 1]._time.slice(0, 5)})`;
  }
}

async function fetchLogs() {
  if (isFetching) return;
  isFetching = true;
  setSyncStatus("syncing", "กำลังอัปเดต...");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(API_URL, { signal: controller.signal });
    const json = await res.json();
    const rows = json.status === "ok" && Array.isArray(json.data)
      ? json.data.map(normalizeRow).filter(Boolean)
      : [];

    if (!rows.length) {
      setSyncStatus("error", "ไม่มีข้อมูล");
      return;
    }

    rows.sort((a, b) => (a._key < b._key ? -1 : a._key > b._key ? 1 : 0));
    const last = rows[rows.length - 1];
    const signature = `${rows.length}|${last._key}|${last.TempCode}|${last.Value}`;
    if (signature === lastSignature) {
      setSyncStatus("ok", "อัปเดตแล้ว");
      return;
    }
    lastSignature = signature;

    logs = rows;
    if (followLatest) $("selectedDate").value = latestDate();
    renderSensorSelect();
    renderAll(false);
    setSyncStatus("ok", "อัปเดตแล้ว");
  } catch (err) {
    console.error("ดึงข้อมูลไม่สำเร็จ:", err);
    setSyncStatus("error", "เชื่อมต่อไม่ได้");
  } finally {
    clearTimeout(timeout);
    isFetching = false;
  }
}

function renderCards() {
  const active = getActiveSensors();
  const targetSet = new Set(active);
  const latest = {};
  let found = 0;

  for (let i = logs.length - 1; i >= 0 && found < active.length; i--) {
    const row = logs[i];
    if (targetSet.has(row.TempCode) && !latest[row.TempCode]) {
      latest[row.TempCode] = row;
      found++;
    }
  }

  $("sensorCards").innerHTML = active.filter((code) => latest[code]).map((code) => {
    const row = latest[code];
    const ok = isNormal(row.Value);
    const rawDiff = Number((row.Value - SET_TEMP).toFixed(1));
    const sign = rawDiff > 0 ? `+${rawDiff.toFixed(1)}` : rawDiff.toFixed(1);
    return `
      <div class="sensor-card ${ok ? "" : "alert"}">
        <div class="sensor-top">
          <span class="sensor-code">${code}</span>
          <span class="status-pill ${ok ? "normal" : "alert"}">${ok ? "ปกติ" : "เกินเกณฑ์"}</span>
        </div>
        <div class="temp-main">${row.Value.toFixed(1)} °C</div>
        <div class="temp-sub">ต่างจากเป้า ${sign} °C</div>
      </div>`;
  }).join("");

  if (logs.length) {
    const last = logs[logs.length - 1];
    $("lastUpdate").textContent = `${last._date} ${last._time.slice(0, 5)}`;
  }
}

function renderAll(resetLog) {
  const { rows, invalid } = getRangeRows();
  currentRows = rows;
  if (resetLog) logLimit = LOG_PAGE_SIZE;
  updateRangeSummary(rows, invalid);
  renderCards();
  renderChart();
  renderSummaryTable();
  renderLogTable();
}

function ensureChart() {
  if (chartInstance) return chartInstance;
  chartInstance = new Chart($("tempChart").getContext("2d"), {
    type: "line",
    data: { labels: [], datasets: [] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          labels: { boxWidth: 10, font: { size: 10 } }
        }
      },
      scales: {
        x: { ticks: { autoSkip: true, maxTicksLimit: 8, maxRotation: 0, font: { size: 10 } } },
        y: { ticks: { font: { size: 10 } } }
      }
    }
  });
  return chartInstance;
}

function renderChart() {
  const rows = currentRows;
  const activeSensors = getActiveSensors();
  const hasData = rows.length > 0 && activeSensors.length > 0;
  $("noDataNote").hidden = hasData;
  $("chartWrapper").hidden = !hasData;
  if (!hasData) return;

  const sensorSet = new Set(activeSensors);
  const multiDay = rows[0]._date !== rows[rows.length - 1]._date;

  let keyCount = 0;
  let prevKey = null;
  rows.forEach((r) => {
    if (r._key !== prevKey) {
      prevKey = r._key;
      keyCount++;
    }
  });
  const step = Math.max(1, Math.ceil(keyCount / MAX_CHART_POINTS));

  const labels = [];
  const series = {};
  activeSensors.forEach((code) => { series[code] = { value: [], dev: [] }; });
  let keyIndex = -1;
  prevKey = null;
  let minV = Infinity;
  let maxV = -Infinity;

  rows.forEach((r) => {
    if (r._key !== prevKey) {
      prevKey = r._key;
      keyIndex++;
      if (keyIndex % step === 0) {
        labels.push(multiDay ? `${r._date.slice(5)} ${r._time.slice(0, 5)}` : r._time.slice(0, 5));
      }
    }
    if (!sensorSet.has(r.TempCode)) return;
    const bucket = Math.floor(keyIndex / step);
    const dev = Math.abs(r.Value - SET_TEMP);
    const s = series[r.TempCode];
    if (s.value[bucket] === undefined || dev > s.dev[bucket]) {
      s.value[bucket] = r.Value;
      s.dev[bucket] = dev;
    }
    if (r.Value < minV) minV = r.Value;
    if (r.Value > maxV) maxV = r.Value;
  });

  const size = labels.length;
  const pointRadius = size > 80 ? 0 : 2.5;
  const datasets = activeSensors.map((code, idx) => {
    const color = SENSOR_COLORS[code] || PALETTE[idx % PALETTE.length];
    return {
      label: code,
      data: Array.from({ length: size }, (_, i) => series[code].value[i] ?? null),
      borderColor: color,
      backgroundColor: color,
      borderWidth: 1.8,
      tension: 0.25,
      spanGaps: true,
      pointRadius,
      pointHoverRadius: 4
    };
  });

  const line = (label, value, color, dash, width) => ({
    label,
    data: new Array(size).fill(value),
    borderColor: color,
    borderDash: dash,
    borderWidth: width,
    pointRadius: 0,
    pointHoverRadius: 0
  });
  datasets.push(
    line("บน 90.5", UPPER_LIMIT, "#dc2626", [5, 5], 1.4),
    line("เป้า 90.0", SET_TEMP, "#16a34a", [], 1.4),
    line("ล่าง 89.5", LOWER_LIMIT, "#ea580c", [5, 5], 1.4)
  );

  const lo = Number.isFinite(minV) ? Math.min(89, Math.floor(minV * 2) / 2) : 89;
  const hi = Number.isFinite(maxV) ? Math.max(91, Math.ceil(maxV * 2) / 2) : 91;

  const chart = ensureChart();
  chart.data.labels = labels;
  chart.data.datasets = datasets;
  chart.options.scales.y.min = Math.max(80, lo);
  chart.options.scales.y.max = Math.min(100, hi);
  chart.update("none");
}

function renderSummaryTable() {
  const body = $("summaryTableBody");
  const activeSensors = getActiveSensors();
  const acc = {};
  activeSensors.forEach((code) => {
    acc[code] = { n: 0, sum: 0, min: Infinity, max: -Infinity };
  });

  currentRows.forEach((r) => {
    const a = acc[r.TempCode];
    if (!a) return;
    a.n++;
    a.sum += r.Value;
    if (r.Value < a.min) a.min = r.Value;
    if (r.Value > a.max) a.max = r.Value;
  });

  const html = activeSensors.filter((code) => acc[code].n > 0).map((code) => {
    const a = acc[code];
    const avg = a.sum / a.n;
    const ok = isNormal(avg);
    return `
      <tr>
        <td><strong>${code}</strong></td>
        <td>${SET_TEMP.toFixed(1)}</td>
        <td>${avg.toFixed(2)}</td>
        <td>${a.min.toFixed(1)}</td>
        <td>${a.max.toFixed(1)}</td>
        <td><span class="status-pill ${ok ? "normal" : "alert"}">${ok ? "ปกติ" : "เช็ก"}</span></td>
      </tr>`;
  });

  body.innerHTML = html.length
    ? html.join("")
    : '<tr><td colspan="6" class="empty-cell">ไม่มีข้อมูล</td></tr>';
}

function renderLogTable() {
  const body = $("logTableBody");
  const moreBtn = $("logMore");
  const activeSet = new Set(getActiveSensors());

  const matches = currentRows.reduce((n, r) => n + (activeSet.has(r.TempCode) ? 1 : 0), 0);

  const html = [];
  for (let i = currentRows.length - 1; i >= 0 && html.length < logLimit; i--) {
    const row = currentRows[i];
    if (!activeSet.has(row.TempCode)) continue;
    const ok = isNormal(row.Value);
    html.push(`
      <tr>
        <td>${row._date.slice(5)}</td>
        <td>${row._time}</td>
        <td><strong>${row.TempCode}</strong></td>
        <td>${row.Value.toFixed(1)}</td>
        <td>${row.Unit ?? "°C"}</td>
        <td><span class="status-pill ${ok ? "normal" : "alert"}">${ok ? "ปกติ" : "แจ้งเตือน"}</span></td>
      </tr>`);
  }

  body.innerHTML = html.length
    ? html.join("")
    : '<tr><td colspan="6" class="empty-cell">ไม่มีข้อมูล</td></tr>';
  $("logCount").textContent = matches ? `${html.length}/${matches}` : "";
  const rest = matches - html.length;
  moreBtn.hidden = rest <= 0;
  moreBtn.textContent = `ดูเพิ่มอีก ${rest.toLocaleString()} แถว`;
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => renderAll(true), 120);
}

$("selectedDate").addEventListener("change", (e) => {
  if (!e.target.value) {
    followLatest = true;
    e.target.value = latestDate();
  } else {
    followLatest = false;
  }
  scheduleRender();
});

["fromHour", "fromMinute", "toHour", "toMinute"].forEach((id) => {
  $(id).addEventListener("change", scheduleRender);
});

$("groupTabs").addEventListener("click", (e) => {
  if (!e.target.classList.contains("tab-btn")) return;
  document.querySelectorAll("#groupTabs .tab-btn").forEach((b) => b.classList.remove("active"));
  e.target.classList.add("active");
  selectedGroup = e.target.dataset.group;
  selectedSensor = "ALL";
  logLimit = LOG_PAGE_SIZE;
  renderSensorSelect();
  renderCards();
  renderChart();
  renderSummaryTable();
  renderLogTable();
});

$("sensorSelect").addEventListener("change", (e) => {
  selectedSensor = e.target.value;
  logLimit = LOG_PAGE_SIZE;
  renderCards();
  renderChart();
  renderSummaryTable();
  renderLogTable();
});

$("logMore").addEventListener("click", () => {
  logLimit += LOG_PAGE_SIZE;
  renderLogTable();
});

populateTimeInputs();
renderSensorSelect();
fetchLogs();
setInterval(() => {
  if (!document.hidden) fetchLogs();
}, REFRESH_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) fetchLogs();
});
