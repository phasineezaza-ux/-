const API_URL = "https://script.google.com/macros/s/AKfycbzOBA9mcSagHYs-vfRofrS-apDXRKHoSGQ1cTV-dU7-OKymYPrThAeB37MWcvpCtO2v0A/exec";

const SET_TEMP = 90.0;
const UPPER_LIMIT = 90.5;
const LOWER_LIMIT = 89.5;
const SENSOR_PALETTE = ["#0f62fe", "#8a3ffc", "#007d79", "#d97706", "#c026d3", "#0891b2", "#4f46e5", "#65a30d"];
const EXPECTED_GROUP_KEYS = ["T11", "T12", "T13", "T14"];

const REFRESH_MS = 30000;
const MAX_CHART_POINTS = 500;

let logs = [];
let currentRows = [];
let selectedSensor = "ALL";
let selectedGroup = "T11";
let overviewGroup = "T11";
let activeView = "overview";
let sensorCodes = [];
let sensorGroups = [];
let followLatest = true;
const chartInstances = {};
let lastSignature = "";
let isFetching = false;
let renderTimer = null;

const $ = (id) => document.getElementById(id);

function isNormal(val) {
  return val >= LOWER_LIMIT && val <= UPPER_LIMIT;
}

function statusLabel(value) {
  if (isNormal(value)) return "✓ ปกติ";
  return value < LOWER_LIMIT ? "▼ ต่ำกว่าเกณฑ์" : "▲ สูงกว่าเกณฑ์";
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
  const tempCode = String(row.TempCode ?? "").trim();
  let time = formatTime(row.Time);
  if (time.length === 5) time += ":00";
  if (!Number.isFinite(value) || !tempCode) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) return null;
  return { ...row, TempCode: tempCode, Value: value, _date: date, _time: time, _key: `${date} ${time}` };
}

function setSyncStatus(state, text) {
  const el = $("syncStatus");
  if (!el) return;
  el.className = `badge-sync ${state}`;
  el.textContent = text;
}

function latestDate() {
  return logs.length ? logs[logs.length - 1]._date : "";
}

function groupKeyForSensor(code) {
  return /\d$/.test(code) ? code.slice(0, -1) : code;
}

function refreshSensorGroups() {
  const grouped = new Map();
  sensorCodes.forEach((code) => {
    const key = groupKeyForSensor(code);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(code);
  });
  const keys = Array.from(new Set([...EXPECTED_GROUP_KEYS, ...grouped.keys()])).sort();
  sensorGroups = keys.map((key) => {
    const expected = EXPECTED_GROUP_KEYS.includes(key)
      ? ["1", "2", "3", "4"].map((channel) => `${key}${channel}`)
      : [];
    const sensors = Array.from(new Set([...expected, ...(grouped.get(key) || [])])).sort();
    return { key, sensors, leader: sensors.includes(`${key}1`) ? `${key}1` : sensors[0] };
  });
}

function getSensorColor(code) {
  const channel = Number(code.slice(-1));
  const colorIndex = Number.isInteger(channel) && channel > 0 ? channel - 1 : 0;
  return SENSOR_PALETTE[colorIndex % SENSOR_PALETTE.length];
}

function getGroupColor(key) {
  const groupIndex = sensorGroups.findIndex((group) => group.key === key);
  return SENSOR_PALETTE[Math.max(0, groupIndex) % SENSOR_PALETTE.length];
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

  const fromHour = $("fromHour").value;
  const fromMinute = $("fromMinute").value;
  const toHour = $("toHour").value;
  const toMinute = $("toMinute").value;

  return {
    from: `${date} ${fromHour}:${fromMinute}:00`,
    to: `${date} ${toHour}:${toMinute}:59`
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
    el.textContent = `${rows.length.toLocaleString()} รายการ (${rows[0]._time.slice(0, 5)}–${rows[rows.length - 1]._time.slice(0, 5)})`;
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
    sensorCodes = Array.from(new Set(rows.map((row) => String(row.TempCode).trim()).filter(Boolean))).sort();
    refreshSensorGroups();
    if (!sensorGroups.some((group) => group.key === selectedGroup)) selectedGroup = sensorGroups[0]?.key || "";
    if (!sensorGroups.some((group) => group.key === overviewGroup)) overviewGroup = sensorGroups[0]?.key || "";
    const currentGroup = sensorGroups.find((group) => group.key === selectedGroup);
    if (currentGroup && selectedSensor !== "ALL" && !currentGroup.sensors.includes(selectedSensor)) selectedSensor = "ALL";
    renderCards();
    if (followLatest) $("selectedDate").value = latestDate();
    renderAll();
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
  const latest = {};
  logs.forEach((row) => {
    latest[row.TempCode] = row;
  });

  $("sensorCards").innerHTML = sensorGroups.map((group) => {
    const row = latest[group.leader] || group.sensors.map((code) => latest[code]).find(Boolean);
    const outOfRange = group.sensors.filter((code) => latest[code] && !isNormal(latest[code].Value));
    const normalOthers = group.sensors.filter((code) => (!row || code !== row.TempCode) && latest[code] && isNormal(latest[code].Value)).length;
    const ok = row && isNormal(row.Value);
    const rawDiff = row ? Number((row.Value - SET_TEMP).toFixed(1)) : 0;
    const sign = rawDiff > 0 ? `+${rawDiff.toFixed(1)}` : rawDiff.toFixed(1);
    return `
      <a class="sensor-card group-card ${outOfRange.length ? "alert" : ""}"
        href="#graphView" data-group="${group.key}" aria-label="ดูรายละเอียด ${group.leader}"
        style="--sensor-color:${getGroupColor(group.key)}">
        <div class="sensor-top">
          <span class="sensor-code">${group.leader}</span>
          <span class="status-pill ${row ? (ok ? "normal" : "alert") : "unknown"}">${row ? statusLabel(row.Value) : "ไม่มีข้อมูล"}</span>
        </div>
        <div class="temp-main">${row ? `${row.Value.toFixed(1)} °C` : "— °C"}</div>
        <div class="temp-sub">${row ? `ต่างจากเป้า ${sign} °C` : "ไม่มีข้อมูลจาก Google Sheets"}</div>
        <p class="group-status ${outOfRange.length ? "alert-text" : ""}">
          ${outOfRange.length ? `ในกลุ่มหลุดเกณฑ์: ${outOfRange.join(", ")}` : row ? `อีก ${normalOthers} จุดในกลุ่มปกติ` : "รอข้อมูลจุดวัดในกลุ่มนี้"}
        </p>
        <span class="detail-button">ดูรายละเอียด ›</span>
      </a>`;
  }).join("");

  const last = logs[logs.length - 1];
  if (last) $("lastUpdate").textContent = `ข้อมูลล่าสุด ${last._date} ${last._time.slice(0, 5)}`;
}

function renderPageView() {
  const isGraphs = activeView === "graphs";
  $("overviewView").hidden = isGraphs;
  $("graphView").hidden = !isGraphs;
  $("pageTitle").textContent = isGraphs ? "กราฟ" : "อุณหภูมิห้องอบ";
  document.querySelectorAll(".main-nav a").forEach((link) => {
    link.classList.toggle("active", link.dataset.view === activeView);
  });
}

function renderGroupTabs() {
  const overviewTabs = $("overviewGroupTabs");
  const graphGroupTabs = $("graphGroupTabs");
  const graphSensorTabs = $("graphSensorTabs");
  overviewTabs.innerHTML = sensorGroups.map((group) => `
    <button type="button" class="group-tab ${group.key === overviewGroup ? "active" : ""}"
      data-group="${group.key}" role="tab" aria-selected="${group.key === overviewGroup}">${group.key}x</button>`).join("");
  graphGroupTabs.innerHTML = `
    <button type="button" class="group-tab ${!selectedGroup ? "active" : ""}" data-group="ALL"
      role="tab" aria-selected="${!selectedGroup}">ทั้งหมด</button>` +
    sensorGroups.map((group) => `
      <button type="button" class="group-tab ${group.key === selectedGroup ? "active" : ""}"
        data-group="${group.key}" role="tab" aria-selected="${group.key === selectedGroup}">${group.key}x</button>`).join("");

  const graphSensors = selectedGroup
    ? sensorGroups.find((group) => group.key === selectedGroup)?.sensors ?? []
    : Array.from(new Set(sensorGroups.flatMap((group) => group.sensors)));
  if (!graphSensors.includes(selectedSensor)) selectedSensor = "ALL";
  graphSensorTabs.innerHTML = `
    <button type="button" class="group-tab ${selectedSensor === "ALL" ? "active" : ""}"
      data-code="ALL" role="tab" aria-selected="${selectedSensor === "ALL"}">ทั้งหมด</button>` +
    graphSensors.map((code) => `
      <button type="button" class="group-tab ${code === selectedSensor ? "active" : ""}"
        data-code="${code}" role="tab" aria-selected="${code === selectedSensor}">${code}</button>`).join("");
}

function renderAll() {
  const { rows, invalid } = getRangeRows();
  currentRows = rows;
  renderPageView();
  renderGroupTabs();
  if (activeView === "graphs") {
    updateRangeSummary(rows, invalid);
    renderChart();
  } else {
    renderSummaryTable();
  }
}

function ensureChart(canvas) {
  return new Chart(canvas.getContext("2d"), {
    type: "line",
    data: { labels: [], datasets: [] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          labels: { boxWidth: 12, font: { size: 11 } }
        }
      },
      scales: {
        x: { grid: { color: "#eef2f7" }, ticks: { autoSkip: true, maxTicksLimit: 8, maxRotation: 0, font: { size: 10 } } },
        y: { grid: { color: "#eef2f7" }, ticks: { font: { size: 10 } } }
      }
    }
  });
}

function renderChart() {
  const rows = currentRows;
  const scopedSensors = selectedGroup
    ? sensorGroups.find((group) => group.key === selectedGroup)?.sensors ?? []
    : Array.from(new Set(sensorGroups.flatMap((group) => group.sensors)));
  const activeSensors = selectedSensor === "ALL" ? scopedSensors : [selectedSensor];
  const activeSet = new Set(activeSensors);
  const hasVisibleData = activeSensors.some((code) => rows.some((row) => row.TempCode === code));
  $("noDataNote").hidden = hasVisibleData;
  $("noDataNote").textContent = rows.length
    ? "ไม่มีข้อมูลของจุดวัดในช่วงเวลาที่เลือก"
    : "ไม่มีข้อมูลในช่วงเวลาที่เลือก";
  const multiDay = rows.length > 0 && rows[0]._date !== rows[rows.length - 1]._date;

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
  let keyIndex = -1;
  prevKey = null;
  rows.forEach((r) => {
    if (r._key !== prevKey) {
      prevKey = r._key;
      keyIndex++;
      if (keyIndex % step === 0) labels.push(multiDay ? `${r._date.slice(5)} ${r._time.slice(0, 5)}` : r._time.slice(0, 5));
    }
  });

  const size = labels.length;
  const pointRadius = size > 80 ? 0 : 2.5;
  const chartGrid = $("chartGrid");
  const chartCodes = Array.from(new Set(sensorGroups.flatMap((group) => group.sensors)));
  chartGrid.querySelectorAll(".chart-card").forEach((panel) => {
    panel.hidden = !activeSet.has(panel.id.replace("chart-", ""));
  });
  chartCodes.forEach((code) => {
    let panel = $(`chart-${code}`);
    if (!panel) {
      panel = document.createElement("section");
      panel.id = `chart-${code}`;
      panel.className = "chart-card";
      panel.innerHTML = `
        <div class="chart-card-header">
          <div>
            <h3>${code}</h3>
            <span class="chart-current"></span>
          </div>
          <span class="chart-status status-pill"></span>
        </div>
        <div class="chart-wrapper">
          <canvas></canvas>
          <div class="chart-empty" hidden>ไม่มีข้อมูลจาก Google Sheets</div>
        </div>`;
      chartGrid.appendChild(panel);
    }

    panel.hidden = !activeSet.has(code);
    panel.style.setProperty("--sensor-color", getSensorColor(code));
    const sensorRows = rows.filter((row) => row.TempCode === code);
    const hasSensorData = sensorRows.length > 0;
    const canvas = panel.querySelector("canvas");
    canvas.hidden = !hasSensorData;
    panel.querySelector(".chart-empty").hidden = hasSensorData;
    const latest = sensorRows[sensorRows.length - 1];
    panel.querySelector(".chart-current").textContent = latest ? `${latest.Value.toFixed(1)} °C` : "ไม่มีข้อมูล";
    const status = panel.querySelector(".chart-status");
    status.className = `chart-status status-pill ${latest ? (isNormal(latest.Value) ? "normal" : "alert") : "unknown"}`;
    status.textContent = latest ? statusLabel(latest.Value) : "ไม่มีข้อมูล";
    if (!chartInstances[code]) chartInstances[code] = ensureChart(canvas);

    const values = new Array(size).fill(null);
    const deviations = new Array(size).fill(-1);
    let currentIndex = -1;
    let currentKey = null;
    let minV = Infinity;
    let maxV = -Infinity;
    rows.forEach((row) => {
      if (row._key !== currentKey) {
        currentKey = row._key;
        currentIndex++;
      }
      if (row.TempCode !== code) return;
      const bucket = Math.floor(currentIndex / step);
      const deviation = Math.abs(row.Value - SET_TEMP);
      if (deviation > deviations[bucket]) {
        values[bucket] = row.Value;
        deviations[bucket] = deviation;
      }
      minV = Math.min(minV, row.Value);
      maxV = Math.max(maxV, row.Value);
    });

    const color = getSensorColor(code);
    const datasets = hasSensorData ? [
      { label: code, data: values, borderColor: color, backgroundColor: color, borderWidth: 2.4, tension: 0.25, spanGaps: true, pointRadius, pointHoverRadius: 4 },
      { label: "บน 90.5", data: new Array(size).fill(UPPER_LIMIT), borderColor: "#c81e1e", borderDash: [6, 5], borderWidth: 1.4, pointRadius: 0 },
      { label: "เป้า 90.0", data: new Array(size).fill(SET_TEMP), borderColor: "#15803d", borderWidth: 1.5, pointRadius: 0 },
      { label: "ล่าง 89.5", data: new Array(size).fill(LOWER_LIMIT), borderColor: "#c2570c", borderDash: [6, 5], borderWidth: 1.4, pointRadius: 0 }
    ] : [];
    const lo = Number.isFinite(minV) ? Math.min(89, Math.floor(minV * 2) / 2) : 89;
    const hi = Number.isFinite(maxV) ? Math.max(91, Math.ceil(maxV * 2) / 2) : 91;
    const chart = chartInstances[code];
    chart.data.labels = labels;
    chart.data.datasets = datasets;
    chart.options.scales.y.min = Math.max(80, lo);
    chart.options.scales.y.max = Math.min(100, hi);
    chart.update("none");
    if (hasSensorData) chart.resize();
  });
}

function renderSummaryTable() {
  const body = $("summaryTableBody");
  const visibleSensors = sensorGroups.find((group) => group.key === overviewGroup)?.sensors ?? [];
  const acc = {};
  visibleSensors.forEach((code) => {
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

  const html = visibleSensors.filter((code) => acc[code] && acc[code].n > 0).map((code) => {
    const a = acc[code];
    const avg = a.sum / a.n;
    const ok = isNormal(avg);
    const hasOutOfRange = currentRows.some((row) => row.TempCode === code && !isNormal(row.Value));
    return `
      <tr>
        <td><strong>${code}</strong></td>
        <td>${SET_TEMP.toFixed(1)}</td>
        <td>${avg.toFixed(2)}</td>
        <td>${a.min.toFixed(1)}</td>
        <td>${a.max.toFixed(1)}</td>
        <td>${ok ? "เฉลี่ยผ่าน" : "เฉลี่ยไม่ผ่าน"}${hasOutOfRange ? " · มีค่าหลุดกรอบ" : ""}</td>
      </tr>`;
  });
  body.innerHTML = html.length
    ? html.join("")
    : '<tr><td colspan="6" class="empty-cell">ไม่มีข้อมูล</td></tr>';
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderAll, 120);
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

$("sensorCards").addEventListener("click", (e) => {
  const card = e.target.closest(".group-card[data-group]");
  if (!card) return;
  e.preventDefault();
  const group = sensorGroups.find((item) => item.key === card.dataset.group);
  if (!group) return;
  selectedGroup = group.key;
  selectedSensor = "ALL";
  activeView = "graphs";
  renderAll();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("overviewGroupTabs").addEventListener("click", (e) => {
  const button = e.target.closest(".group-tab");
  if (!button) return;
  overviewGroup = button.dataset.group;
  renderGroupTabs();
  renderSummaryTable();
});

$("graphGroupTabs").addEventListener("click", (e) => {
  const button = e.target.closest(".group-tab");
  if (!button) return;
  selectedGroup = button.dataset.group === "ALL" ? "" : button.dataset.group;
  selectedSensor = "ALL";
  renderAll();
});

$("graphSensorTabs").addEventListener("click", (e) => {
  const button = e.target.closest(".group-tab");
  if (!button) return;
  selectedSensor = button.dataset.code;
  renderAll();
});

document.querySelector(".main-nav").addEventListener("click", (e) => {
  const link = e.target.closest("a[data-view]");
  if (!link) return;
  e.preventDefault();
  activeView = link.dataset.view;
  if (activeView === "graphs" && !selectedGroup) {
    selectedGroup = sensorGroups[0]?.key || "";
    selectedSensor = "ALL";
  }
  renderAll();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

populateTimeInputs();
fetchLogs();
setInterval(() => {
  if (!document.hidden) fetchLogs();
}, REFRESH_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) fetchLogs();
});
