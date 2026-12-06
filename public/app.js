const $ = (selector) => document.querySelector(selector);
const roles = {
  people: 'People',
  food: 'Food supply team',
  rescue: 'Rescue team',
  hospital: 'Hospital team',
  local_officer: 'Local officer',
};
const rolePages = {
  people: '/people.html',
  food: '/food.html',
  rescue: '/rescue.html',
  hospital: '/hospital.html',
  local_officer: '/officer.html',
};
const ALLOWED_NEXT_PATHS = new Set([
  '/',
  '/index.html',
  '/people.html',
  '/food.html',
  '/rescue.html',
  '/hospital.html',
  '/officer.html',
]);

const SESSION_TOKEN_KEY = 'cs_tab_session_token';
const SESSION_USER_KEY = 'cs_tab_session_user';
const DRAFT_REQUEST_KEY = 'cs_people_draft';

const pageKind = document.body.dataset.pageKind || 'chooser';
const defaultRole = document.body.dataset.defaultRole || null;

let selectedRole = defaultRole;
let user = null;
let signupMode = false;
let streamController = null;
let streamReconnectTimer = null;
let teamCoordinates = null;
let notificationItems = [];
let notificationIds = new Set();
let unreadNotifications = 0;
let officerMap = null;
let officerHeat = null;
let officerReportMarkers = null;
let officerSelectionMarker = null;
let officerReports = [];
let lastAuthSyncAt = 0;

function getSessionToken() {
  try {
    return sessionStorage.getItem(SESSION_TOKEN_KEY) || '';
  } catch (_) {
    return '';
  }
}

function setSessionState(token, nextUser) {
  user = nextUser || null;
  try {
    if (token) sessionStorage.setItem(SESSION_TOKEN_KEY, token);
    else sessionStorage.removeItem(SESSION_TOKEN_KEY);
    if (nextUser) sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(nextUser));
    else sessionStorage.removeItem(SESSION_USER_KEY);
  } catch (_) {}
}

function clearSessionState() {
  user = null;
  try {
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_USER_KEY);
  } catch (_) {}
}

function roleLabel(role) {
  return roles[role] || 'Community Support';
}

function rolePagePath(role) {
  return rolePages[role] || '/';
}

function sanitizeNextUrl(rawNext, fallbackRole = null) {
  if (typeof rawNext === 'string' && rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/\\')) {
    try {
      const parsed = new URL(rawNext, window.location.origin);
      if (parsed.origin === window.location.origin && ALLOWED_NEXT_PATHS.has(parsed.pathname)) {
        return parsed.pathname;
      }
    } catch (_) {}
  }
  return fallbackRole ? rolePagePath(fallbackRole) : '/';
}

function loginUrlFor(role, nextPath = null) {
  const params = new URLSearchParams();
  if (role && roles[role]) params.set('role', role);
  if (nextPath) params.set('next', sanitizeNextUrl(nextPath, role));
  const qs = params.toString();
  return `/login.html${qs ? `?${qs}` : ''}`;
}

function parseServerDate(value) {
  if (!value) return new Date();
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    return new Date(`${str.replace(' ', 'T')}Z`);
  }
  return new Date(str);
}

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 3200);
}

function setStatus(text) {
  const el = $('#statusText');
  if (el) el.textContent = text;
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function stopEvents() {
  clearTimeout(streamReconnectTimer);
  streamReconnectTimer = null;
  if (streamController) {
    streamController.abort();
    streamController = null;
  }
}

function clearSensitiveDom() {
  stopEvents();
  notificationItems = [];
  notificationIds.clear();
  unreadNotifications = 0;
  renderNotifications();
  updateNotificationCount();

  const messages = $('#messages');
  if (messages) messages.replaceChildren();
  const assignments = $('#assignments');
  if (assignments) assignments.replaceChildren();
  const reportList = $('#officerReportList');
  if (reportList) reportList.replaceChildren();
  officerReports = [];
  teamCoordinates = null;
  if (officerReportMarkers) officerReportMarkers.clearLayers();
  if (officerHeat) officerHeat.setLatLngs([]);
  if (officerSelectionMarker) {
    officerSelectionMarker.remove();
    officerSelectionMarker = null;
  }
  const teamForm = $('#teamForm');
  if (teamForm) teamForm.reset();
  const officerForm = $('#officerReportForm');
  if (officerForm) officerForm.reset();
}

function handleSessionInvalidated(redirectToLogin = false) {
  clearSessionState();
  clearSensitiveDom();
  if (pageKind === 'protected') {
    window.location.replace(loginUrlFor(defaultRole, window.location.pathname));
    return;
  }
  if (pageKind === 'people') {
    if (redirectToLogin) {
      window.location.href = loginUrlFor('people', '/people.html');
      return;
    }
    renderPeopleUnauthenticated();
    return;
  }
  if (pageKind === 'chooser') {
    renderChooserState();
  }
}

async function api(url, options = {}) {
  const token = getSessionToken();
  const headers = {
    'Content-Type': 'application/json',
    'X-Session-Isolation': 'tab',
    ...(options.headers || {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, {
    credentials: 'omit',
    ...options,
    headers,
  });
  const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (response.status === 401 && !options.skipAuthReset && !url.startsWith('/api/auth/login') && !url.startsWith('/api/auth/signup')) {
    const hadToken = Boolean(token);
    clearSessionState();
    clearSensitiveDom();
    if (hadToken && (pageKind === 'protected' || pageKind === 'people')) {
      toast(data.detail || 'Your session expired. Please sign in again.');
      if (pageKind === 'protected') {
        window.location.replace(loginUrlFor(defaultRole, window.location.pathname));
      } else if (pageKind === 'people') {
        renderPeopleUnauthenticated();
      }
    }
  }
  if (!response.ok) {
    const err = new Error(data.detail || 'Something went wrong. Please try again.');
    err.status = response.status;
    throw err;
  }
  return data;
}

function notificationSummary(item) {
  const payload = item.payload || {};
  if (item.type === 'officer.reported') return `${payload.hazardType || 'Hazard'} reported near ${payload.locationLabel || 'Wayanad'}: ${payload.summary || ''}`;
  if (item.type === 'hazard.cleared') return `✓ ${payload.hazardType || 'Hazard'} near ${payload.locationLabel || 'Wayanad'} marked cleared.`;
  if (item.type === 'hazard.stale_check') return `⏳ Confirm status: ${payload.message || `Is the hazard near ${payload.locationLabel || 'area'} cleared?`}`;
  if (item.type === 'cluster.escalated') return `🚨 Cluster alert (${payload.count || ''} incidents) near ${payload.locationLabel || 'area'}: ${payload.summary || ''}`;
  if (item.type === 'route.advisory') return `⚠ Route advisory near ${payload.locationLabel || 'destination'}: ${payload.suggestion || `${payload.hazardType || 'hazard'} reported nearby.`}`;
  if (item.type === 'assignment.offered') return payload.message || `New ${roleLabel(payload.category).toLowerCase()} request near ${payload.locationLabel || 'your area'}.`;
  if (item.type === 'assignment.timed_out') return 'An assignment offer expired and was re-dispatched.';
  if (item.type === 'request.clarification') return payload.question || 'Please share the missing details so we can dispatch help.';
  if (item.type === 'request.offered') return `A nearby ${payload.teamName || 'team'} is reviewing your request.`;
  if (item.type === 'request.accepted') return `${payload.teamName || 'A team'} accepted your request.`;
  if (item.type === 'request.declined') return `${payload.teamName || 'A team'} could not take the request. Finding another team.`;
  if (item.type === 'request.completed') return `${payload.teamName || 'The team'} marked your request complete.`;
  if (item.type === 'request.unmatched') return 'Your request is saved, but no available team matched it yet.';
  if (item.type === 'request.created') return 'Your request was received.';
  if (item.type === 'assignment.accepted') return 'You accepted a help request.';
  if (item.type === 'assignment.declined') return 'You declined a help request.';
  if (item.type === 'assignment.completed') return 'You marked a request complete.';
  if (item.type === 'team.profile.updated') return 'Your team profile was updated.';
  return 'There is a new community support update.';
}

function updateNotificationCount() {
  const badge = $('#notificationCount');
  const button = $('#notificationButton');
  if (!badge || !button) return;
  badge.hidden = unreadNotifications === 0;
  badge.textContent = unreadNotifications > 99 ? '99+' : String(unreadNotifications);
  button.setAttribute('aria-label', `Notifications, ${unreadNotifications} unread`);
}

function renderNotifications() {
  const list = $('#notificationList');
  const empty = $('#notificationEmpty');
  if (!list || !empty) return;
  list.replaceChildren();
  for (const item of notificationItems.slice(0, 12)) {
    const row = document.createElement('li');
    const title = document.createElement('b');
    const detail = document.createElement('span');
    const time = document.createElement('time');
    title.textContent = item.type === 'assignment.offered' ? 'New help request' : 'Community update';
    detail.textContent = notificationSummary(item);
    const date = parseServerDate(item.createdAt);
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    row.append(title, detail, time);
    list.append(row);
  }
  empty.hidden = notificationItems.length > 0;
}

function addNotification(item, live = false) {
  if (!item?.id || notificationIds.has(item.id)) return;
  notificationIds.add(item.id);
  notificationItems.unshift(item);
  notificationItems = notificationItems.slice(0, 50);
  if (live) unreadNotifications += 1;
  updateNotificationCount();
  renderNotifications();
}

async function loadNotifications() {
  if (!$('#notificationList')) return;
  const { notifications } = await api('/api/notifications');
  for (const item of [...notifications].reverse()) addNotification(item);
}

if ($('#notificationButton')) {
  $('#notificationButton').addEventListener('click', () => {
    const panel = $('#notificationPanel');
    const opening = panel.hidden;
    panel.hidden = !opening;
    $('#notificationButton').setAttribute('aria-expanded', String(opening));
    if (opening) {
      unreadNotifications = 0;
      updateNotificationCount();
    }
  });
}
if ($('#closeNotifications')) {
  $('#closeNotifications').addEventListener('click', () => {
    $('#notificationPanel').hidden = true;
    $('#notificationButton').setAttribute('aria-expanded', 'false');
    $('#notificationButton').focus();
  });
}

async function performLogout(redirectTarget = null) {
  const token = getSessionToken();
  try {
    if (token) {
      await api('/api/auth/logout', { method: 'POST', body: '{}', skipAuthReset: true });
    }
  } catch (_) {}
  clearSessionState();
  try { sessionStorage.removeItem(DRAFT_REQUEST_KEY); } catch (_) {}
  clearSensitiveDom();
  if (redirectTarget) {
    window.location.href = redirectTarget;
    return;
  }
  if (pageKind === 'protected') {
    window.location.replace(loginUrlFor(defaultRole, window.location.pathname));
  } else if (pageKind === 'people') {
    renderPeopleUnauthenticated();
    toast('Signed out.');
  } else if (pageKind === 'login') {
    renderLoginPage(user);
    toast('Signed out.');
  } else {
    renderChooserState();
    toast('Signed out.');
  }
}

if ($('#logoutButton')) {
  $('#logoutButton').addEventListener('click', () => performLogout());
}

// --- Geolocation helper ---
async function locate() {
  if (!navigator.geolocation) throw new Error('Location is not available in this browser.');
  return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
    ({ coords }) => resolve({ latitude: coords.latitude, longitude: coords.longitude }),
    () => reject(new Error('Could not get your location. Allow location access or enter a place name.')),
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
  ));
}

function placeLabel(coords) {
  return `${coords.latitude.toFixed(4)}, ${coords.longitude.toFixed(4)}`;
}

// --- Officer Map & Reports ---
function officerMapMessage(message) {
  const el = $('#officerMapMessage');
  if (!el) return;
  el.textContent = message;
  el.hidden = !message;
}

function officerSeverityColor(severity) {
  return ({ low: '#4f9b63', medium: '#e0b936', high: '#e87532', critical: '#c93e39' })[severity] || '#e0b936';
}

function officerSeverityWeight(severity) {
  return ({ low: 0.3, medium: 0.5, high: 0.78, critical: 1 })[severity] || 0.5;
}

let officerPinSource = 'none';
let officerGeocodeTimer = null;

function setOfficerPoint(latitude, longitude, locationName = '', source = 'manual') {
  const form = $('#officerReportForm');
  if (!form) return;
  officerPinSource = source;
  form.elements.latitude.value = latitude;
  form.elements.longitude.value = longitude;
  if (locationName && !form.elements.location_label.value.trim()) form.elements.location_label.value = locationName;
  $('#officerLocationStatus').textContent = source === 'auto'
    ? `Landmark pinned: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`
    : `Pin set: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
  if (officerMap && window.L) {
    if (officerSelectionMarker) officerSelectionMarker.remove();
    officerSelectionMarker = L.circleMarker([latitude, longitude], {
      radius: 9, color: '#fffefa', weight: 3, fillColor: '#536e5d', fillOpacity: 1,
    }).addTo(officerMap).bindTooltip(source === 'auto' ? 'Auto-pinned from landmark' : 'Selected report location');
    if (source === 'auto') officerMap.setView([latitude, longitude], Math.max(officerMap.getZoom(), 13));
    else officerMap.panTo([latitude, longitude]);
  }
}

async function resolveOfficerLandmark(locationText) {
  const query = (locationText || '').trim();
  if (query.length < 2) return null;
  try {
    const geo = await api('/api/geocode', {
      method: 'POST',
      body: JSON.stringify({ location_label: query }),
    });
    if (geo && Number.isFinite(Number(geo.latitude)) && Number.isFinite(Number(geo.longitude))) {
      return { latitude: Number(geo.latitude), longitude: Number(geo.longitude), matched: Boolean(geo.matched) };
    }
  } catch (_) {}
  return null;
}

function initOfficerMap() {
  if (!$('#officerMap')) return;
  if (!window.L) {
    officerMapMessage('The map library did not load. Try reloading with an internet connection, or use device location.');
    return;
  }
  if (officerMap) {
    requestAnimationFrame(() => officerMap.invalidateSize());
    return;
  }
  const wayanadCenter = [11.6854, 76.1320];
  officerMap = L.map('officerMap', { zoomControl: true }).setView(wayanadCenter, 10);
  const street = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  });
  const satellite = L.tileLayer('https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  }).addTo(officerMap);
  officerHeat = typeof L.heatLayer === 'function' ? L.heatLayer([], {
    radius: 31, blur: 22, maxZoom: 14, minOpacity: 0.3,
    gradient: { 0.25: '#55a66d', 0.5: '#ebcc4a', 0.75: '#ed873b', 1: '#d83d38' },
  }).addTo(officerMap) : null;
  officerReportMarkers = L.layerGroup().addTo(officerMap);
  const overlays = { 'Report pins': officerReportMarkers };
  if (officerHeat) overlays['Hazard heat'] = officerHeat;
  else officerMapMessage('Heat layer unavailable; report pins will still appear.');
  L.control.layers({ 'Satellite imagery': satellite, 'Street map': street }, overlays, { collapsed: false }).addTo(officerMap);
  officerMap.on('click', (event) => setOfficerPoint(event.latlng.lat, event.latlng.lng));
  officerMap.on('baselayerchange', () => requestAnimationFrame(() => officerMap.invalidateSize()));
  requestAnimationFrame(() => officerMap.invalidateSize());
}

function renderOfficerReports(reports) {
  officerReports = reports;
  const activeReports = reports.filter((r) => (r.status || 'active') !== 'cleared');
  const count = activeReports.length;
  $('#officerReportCount').textContent = `${count} active · ${reports.length} total`;
  const list = $('#officerReportList');
  list.replaceChildren();
  $('#officerReportsEmpty').hidden = reports.length > 0;
  if (officerMap) {
    if (officerHeat) officerHeat.setLatLngs(activeReports.map((r) => [Number(r.latitude), Number(r.longitude), officerSeverityWeight(r.severity)]));
    officerReportMarkers.clearLayers();
    for (const report of reports) {
      const isCleared = (report.status || 'active') === 'cleared';
      const marker = L.circleMarker([Number(report.latitude), Number(report.longitude)], {
        radius: isCleared ? 6 : 8,
        color: '#fffefa',
        weight: 2,
        fillColor: isCleared ? '#8a9188' : officerSeverityColor(report.severity),
        fillOpacity: isCleared ? 0.55 : 0.95,
      });
      const popup = document.createElement('div');
      const title = document.createElement('strong');
      const detail = document.createElement('p');
      const place = document.createElement('small');
      title.textContent = `${report.hazard_type.replaceAll('_', ' ')} · ${report.severity}${isCleared ? ' (Cleared)' : ''}`;
      detail.textContent = report.raw_message;
      place.textContent = report.location_label;
      popup.append(title, detail, place);
      marker.bindPopup(popup).addTo(officerReportMarkers);
    }
  }
  for (const report of reports.slice(0, 20)) {
    const status = report.status || 'active';
    const row = document.createElement('li');
    row.className = 'officer-report-row';
    const button = document.createElement('button');
    const heading = document.createElement('span');
    const text = document.createElement('span');
    const meta = document.createElement('small');
    button.type = 'button';
    button.className = `officer-report-item ${status === 'cleared' ? 'is-cleared' : ''}`;
    button.dataset.latitude = report.latitude;
    button.dataset.longitude = report.longitude;
    heading.className = 'officer-report-title';
    heading.textContent = `${report.hazard_type.replaceAll('_', ' ')} · ${report.severity}`;
    const pill = document.createElement('span');
    pill.className = `hazard-status-pill ${status}`;
    pill.textContent = status;
    heading.append(' ', pill);
    text.textContent = report.raw_message;
    meta.textContent = `${report.summary} · ${report.location_label} · ${report.officer_name || 'Local officer'} · ${parseServerDate(report.created_at).toLocaleString()}`;
    button.append(heading, text, meta);
    row.append(button);
    if (status !== 'cleared') {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'secondary-button clear-hazard-button';
      clearBtn.dataset.clearReport = report.id;
      clearBtn.textContent = 'Mark cleared';
      row.append(clearBtn);
    }
    list.append(row);
  }
}

async function loadOfficerReports() {
  const { reports } = await api('/api/officer/reports');
  renderOfficerReports(reports);
}

if ($('#officerUseLocation')) {
  $('#officerUseLocation').addEventListener('click', async () => {
    const button = $('#officerUseLocation');
    button.disabled = true;
    try {
      const coords = await locate();
      setOfficerPoint(coords.latitude, coords.longitude, 'Current device location', 'manual');
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  });
}

if ($('#officerReportForm')) {
  const officerFormEl = $('#officerReportForm');
  const officerLocInput = officerFormEl.elements.location_label;
  if (officerLocInput) {
    officerLocInput.addEventListener('input', () => {
      clearTimeout(officerGeocodeTimer);
      if (officerPinSource === 'manual') return;
      const query = officerLocInput.value.trim();
      if (query.length < 3) {
        officerFormEl.elements.latitude.value = '';
        officerFormEl.elements.longitude.value = '';
        officerPinSource = 'none';
        if (officerSelectionMarker) {
          officerSelectionMarker.remove();
          officerSelectionMarker = null;
        }
        $('#officerLocationStatus').textContent = 'Type a landmark to auto-pin, or click map';
        return;
      }
      $('#officerLocationStatus').textContent = 'Finding landmark on map…';
      officerGeocodeTimer = setTimeout(async () => {
        const currentQuery = officerLocInput.value.trim();
        if (currentQuery !== query || officerPinSource === 'manual') return;
        const geo = await resolveOfficerLandmark(currentQuery);
        if (geo && officerLocInput.value.trim() === currentQuery && officerPinSource !== 'manual') {
          setOfficerPoint(geo.latitude, geo.longitude, '', 'auto');
        }
      }, 500);
    });
  }

  officerFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!user || user.role !== 'local_officer') {
      handleSessionInvalidated(true);
      return;
    }
    const form = event.currentTarget;
    const values = new FormData(form);
    const locationText = String(values.get('location_label') || '').trim();
    if (locationText.length < 2) {
      toast('Add a place, road, or landmark.');
      return;
    }
    const button = $('#officerSubmit');
    button.disabled = true;
    try {
      let lat = Number(form.elements.latitude.value) || 0;
      let lon = Number(form.elements.longitude.value) || 0;
      if (!form.elements.latitude.value || !form.elements.longitude.value) {
        const geo = await resolveOfficerLandmark(locationText);
        if (geo) {
          lat = geo.latitude;
          lon = geo.longitude;
          setOfficerPoint(lat, lon, '', 'auto');
        }
      }
      const { report } = await api('/api/officer/reports', {
        method: 'POST',
        body: JSON.stringify({
          message: values.get('message'),
          location_label: locationText,
          latitude: lat,
          longitude: lon,
        }),
      });
      form.elements.message.value = '';
      form.elements.location_label.value = '';
      form.elements.latitude.value = '';
      form.elements.longitude.value = '';
      officerPinSource = 'none';
      if (officerSelectionMarker) {
        officerSelectionMarker.remove();
        officerSelectionMarker = null;
      }
      $('#officerLocationStatus').textContent = 'Type a landmark to auto-pin, or click map';
      toast(`${report.hazardType.replaceAll('_', ' ')} report added · ${report.severity}`);
      await loadOfficerReports();
      if (officerMap && Number.isFinite(Number(report.latitude)) && Number.isFinite(Number(report.longitude))) {
        officerMap.setView([Number(report.latitude), Number(report.longitude)], Math.max(officerMap.getZoom(), 13));
      }
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  });
}

if ($('#officerReportList')) {
  $('#officerReportList').addEventListener('click', async (event) => {
    const clearBtn = event.target.closest('[data-clear-report]');
    if (clearBtn) {
      clearBtn.disabled = true;
      try {
        await api(`/api/officer/reports/${encodeURIComponent(clearBtn.dataset.clearReport)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: 'cleared' }),
        });
        toast('Hazard marked cleared. Active teams updated.');
        await loadOfficerReports();
      } catch (err) {
        toast(err.message);
        clearBtn.disabled = false;
      }
      return;
    }
    const button = event.target.closest('.officer-report-item');
    if (!button || !officerMap) return;
    const latitude = Number(button.dataset.latitude);
    const longitude = Number(button.dataset.longitude);
    officerMap.setView([latitude, longitude], 14);
    const report = officerReports.find((item) => Number(item.latitude) === latitude && Number(item.longitude) === longitude);
    if (report && officerReportMarkers) {
      officerReportMarkers.eachLayer((marker) => {
        if (marker.getLatLng().lat === latitude && marker.getLatLng().lng === longitude) marker.openPopup();
      });
    }
  });
}

// --- Team Setup & Assignments ---
function teamFields(role) {
  if (role === 'food') return '<label>People you can supply<input name="food_people" type="number" min="1" placeholder="e.g. 200" required></label>';
  if (role === 'rescue') return '<label>Rescue teams available<input name="rescue_teams" type="number" min="1" placeholder="e.g. 4" required></label><fieldset><legend>Equipment</legend><label class="check"><input name="equipment" type="checkbox" value="Boats"> Boats</label><label class="check"><input name="equipment" type="checkbox" value="Rescue Radar"> Rescue Radar</label><label class="check"><input name="equipment" type="checkbox" value="Ropes & Harnesses"> Ropes &amp; Harnesses</label><label class="check"><input name="equipment" type="checkbox" value="Medical Kit"> Medical Kit</label><label class="check"><input name="equipment" type="checkbox" value="Other"> Other</label></fieldset>';
  return '<label>Ambulances<input name="ambulances" type="number" min="0" placeholder="e.g. 10" required></label><label>Hospital beds<input name="beds" type="number" min="1" placeholder="e.g. 60" required></label><label>Doctors available<input name="doctors" type="number" min="0" placeholder="e.g. 30" required></label>';
}

function showTeamSetup(profile = null) {
  $('#teamSetup').hidden = false;
  $('#teamBoard').hidden = true;
  $('#resourceFields').innerHTML = teamFields(user.role);
  if (profile) {
    const form = $('#teamForm');
    for (const key of ['location_label', 'food_people', 'rescue_teams', 'ambulances', 'beds', 'doctors']) {
      if (form.elements[key]) form.elements[key].value = profile[key] ?? '';
    }
    form.elements.available.checked = profile.available;
    form.elements.latitude.value = profile.latitude;
    form.elements.longitude.value = profile.longitude;
    teamCoordinates = { latitude: profile.latitude, longitude: profile.longitude };
    form.elements.location_label.dataset.set = 'yes';
    $('#teamLocationButton').textContent = '⌖ Location saved';
    if (form.elements.equipment) {
      [...form.querySelectorAll('[name="equipment"]')].forEach((el) => {
        el.checked = profile.equipment.includes(el.value);
      });
    }
  }
}

function formatHazardType(type) {
  return String(type || 'hazard').replace(/_/g, ' ');
}

function renderRouteAdvisoryHtml(advisories) {
  if (!Array.isArray(advisories) || !advisories.length) return '';
  const rank = { critical: 4, high: 3, medium: 2, low: 1 };
  let topSeverity = 'low';
  let suggestion = '';
  for (const adv of advisories) {
    const sev = String(adv.severity || 'medium').toLowerCase();
    if ((rank[sev] || 0) > (rank[topSeverity] || 0)) topSeverity = sev;
    if (!suggestion && adv.suggestion) suggestion = adv.suggestion;
  }
  const itemsHtml = advisories.slice(0, 3).map((adv) => {
    const typeLabel = formatHazardType(adv.hazard_type);
    const sevLabel = String(adv.severity || 'medium');
    const dist = Number(adv.distance_km || 0).toFixed(1);
    const srcLabel = adv.source === 'people' ? 'Citizen report' : 'Officer report';
    return `
      <div class="route-advisory-item">
        <div class="route-advisory-meta">
          <span class="route-advisory-type">🚧 ${escapeHtml(typeLabel)}</span>
          <span class="route-advisory-sev ${escapeHtml(sevLabel.toLowerCase())}">${escapeHtml(sevLabel)}</span>
          <span class="route-advisory-dist">${dist} km · ${escapeHtml(adv.location_label || '')} · ${srcLabel}</span>
        </div>
        ${adv.summary ? `<p class="route-advisory-summary">“${escapeHtml(adv.summary)}”</p>` : ''}
      </div>`;
  }).join('');
  return `
    <div class="route-advisory sev-${escapeHtml(topSeverity)}" role="status" aria-live="polite">
      <div class="route-advisory-head">⚠ Route advisory (${advisories.length} nearby ${advisories.length === 1 ? 'hazard' : 'hazards'})</div>
      ${suggestion ? `<p class="route-advisory-suggestion">💡 ${escapeHtml(suggestion)}</p>` : ''}
      ${itemsHtml}
    </div>`;
}

async function loadAssignments() {
  const [assignmentData, profileData] = await Promise.all([
    api('/api/team/assignments'),
    api('/api/team/profile'),
  ]);
  const { assignments } = assignmentData;
  const { profile } = profileData;
  const container = $('#assignments');

  // Render remaining capacity status bar
  let capacityBar = document.getElementById('capacityBar');
  if (!capacityBar) {
    capacityBar = document.createElement('div');
    capacityBar.id = 'capacityBar';
    capacityBar.className = 'capacity-bar';
    container.parentElement.insertBefore(capacityBar, container);
  }
  if (profile) {
    let capacityHtml = '';
    let remaining = 0;
    const capClass = (val, lowAt = 3) => (val <= 0 ? 'depleted' : val <= lowAt ? 'low' : 'ok');
    if (user.role === 'food') {
      remaining = profile.food_people || 0;
      capacityHtml = `<span class="capacity-text">🍚 ${remaining} people capacity remaining</span>`;
    } else if (user.role === 'hospital') {
      const beds = profile.beds || 0;
      const docs = profile.doctors || 0;
      const ambs = profile.ambulances || 0;
      remaining = Math.min(beds, docs);
      capacityHtml = `<span class="capacity-text hospital-cap"><span class="cap-item ${capClass(beds, 5)}">🛏 ${beds} beds</span> · <span class="cap-item ${capClass(docs, 2)}">🩺 ${docs} doctors</span> · <span class="cap-item ${capClass(ambs, 1)}">🚑 ${ambs} ambulances remaining</span></span>`;
    } else if (user.role === 'rescue') {
      remaining = profile.rescue_teams || 0;
      const activeSquads = assignments.filter((a) => a.assignment_status === 'offered' || a.assignment_status === 'accepted').length;
      const totalSquads = remaining + activeSquads;
      capacityHtml = `<span class="capacity-text">🛡 ${remaining} of ${totalSquads} squads available</span>`;
    }
    const statusClass = capClass(remaining, 3);
    capacityBar.innerHTML = capacityHtml;
    capacityBar.className = `capacity-bar ${statusClass}`;
    capacityBar.hidden = false;
  } else {
    capacityBar.hidden = true;
  }

  if (!assignments.length) {
    container.innerHTML = '<div class="empty-card"><span>✳</span><b>You’re all caught up.</b><p>New nearby requests will arrive here in real time.</p></div>';
    return;
  }
  container.innerHTML = assignments.map((item, idx) => {
    const alloc = Number(item.allocated_count || 0);
    const totalPpl = Number(item.people_count || 0);
    const countLabel = alloc > 0 && alloc < totalPpl ? `${alloc} assigned (split of ${totalPpl} people)` : `${totalPpl} people`;
    return `
    <article class="assignment">
      <div class="assignment-top">
        <span class="category-chip">${escapeHtml(item.category)}</span>
        <span class="urgency-badge ${escapeHtml(item.urgency || 'normal')}">${{'critical':'🔴 Critical','urgent':'🟡 Urgent','normal':'🟢 Normal'}[item.urgency] || '🟢 Normal'}</span>
        ${item.parent_request_id ? '<span class="agent-badge">🤖 Route clearance</span>' : ''}
        <span class="assignment-status ${escapeHtml(item.assignment_status)}">${escapeHtml(item.assignment_status)}</span>
      </div>
      ${item.rescue_type ? `<span class="rescue-type-tag">${{'flood':'🚤 Flood rescue','structural':'🏗 Structural rescue','stranded':'🏔 Stranded rescue','other':'🆘 Rescue'}[item.rescue_type] || '🆘 Rescue'}</span>` : ''}
      <h3>${escapeHtml(item.raw_message)}</h3>
      <p>⌖ ${escapeHtml(item.location_label)} · ${Number(item.distance_km).toFixed(1)} km away · ${countLabel}</p>
      ${item.agent_notes ? `<p class="agent-note">🤖 Coordinator: ${escapeHtml(item.agent_notes)}</p>` : ''}
      <div class="assignment-map" id="amap-${idx}" data-lat="${item.latitude}" data-lon="${item.longitude}" data-label="${escapeHtml(item.location_label)}" data-people="${alloc || totalPpl}" data-urgency="${escapeHtml(item.urgency || 'normal')}" data-category="${escapeHtml(item.category)}"></div>
      ${renderRouteAdvisoryHtml(item.route_advisories)}
      ${item.ambulance_dispatched ? '<p class="ambulance-indicator">🚑 Ambulance dispatched</p>' : ''}
      ${item.assignment_status === 'offered'
        ? `<div class="assignment-actions"><button class="primary-button" data-action="accepted" data-id="${escapeHtml(item.assignment_id)}">Accept task</button><button class="secondary-button" data-action="declined" data-id="${escapeHtml(item.assignment_id)}">Decline</button></div>`
        : item.assignment_status === 'accepted'
          ? (item.category === 'rescue'
            ? `<div class="assignment-actions"><button class="primary-button" data-complete="${escapeHtml(item.assignment_id)}">Mark complete</button><button class="secondary-button" data-complete-cleared="${escapeHtml(item.assignment_id)}">Complete &amp; road cleared</button></div>`
            : `<button class="primary-button" data-complete="${escapeHtml(item.assignment_id)}">Mark complete</button>`)
          : ''}
    </article>`;
  }).join('');

  // Initialize Leaflet maps for each assignment card
  if (typeof L !== 'undefined') {
    assignments.forEach((item, idx) => {
      const el = document.getElementById(`amap-${idx}`);
      if (!el) return;
      const lat = Number(el.dataset.lat);
      const lon = Number(el.dataset.lon);
      if (!lat && !lon) return;
      try {
        const map = L.map(el, { zoomControl: false, attributionControl: false, dragging: true, scrollWheelZoom: false }).setView([lat, lon], 14);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }).addTo(map);
        const urgency = el.dataset.urgency;
        const color = urgency === 'critical' ? '#d44' : urgency === 'urgent' ? '#e88' : '#6b8f6b';
        const icon = L.divIcon({ className: 'map-pin-icon', html: `<div style="background:${color};width:14px;height:14px;border-radius:50%;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.3)"></div>`, iconSize: [18, 18], iconAnchor: [9, 9] });
        L.marker([lat, lon], { icon }).addTo(map).bindPopup(`<b>${el.dataset.label}</b><br>${el.dataset.people} people · ${el.dataset.category}`);
        // Invalidate size after render
        setTimeout(() => map.invalidateSize(), 200);
      } catch (_) {}
    });
  }
}

if ($('#teamLocationButton')) {
  $('#teamLocationButton').addEventListener('click', async () => {
    try {
      const coords = await locate();
      teamCoordinates = coords;
      $('#teamForm').elements.latitude.value = coords.latitude;
      $('#teamForm').elements.longitude.value = coords.longitude;
      if (!$('#teamForm').elements.location_label.value.trim()) {
        $('#teamForm').elements.location_label.value = placeLabel(coords);
      }
      $('#teamLocationButton').textContent = '⌖ Location added';
    } catch (error) {
      toast(error.message);
    }
  });
}

if ($('#teamForm')) {
  $('#teamForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!user || !['food', 'rescue', 'hospital'].includes(user.role)) {
      handleSessionInvalidated(true);
      return;
    }
    const form = event.currentTarget;
    const f = new FormData(form);
    const lat = Number(form.elements.latitude.value);
    const lon = Number(form.elements.longitude.value);
    if (!form.elements.latitude.value || !form.elements.longitude.value) {
      toast('Use your location to enable nearest-team dispatch.');
      return;
    }
    const body = {
      location_label: f.get('location_label'),
      latitude: lat,
      longitude: lon,
      available: f.has('available'),
      food_people: Number(f.get('food_people') || 0),
      rescue_teams: Number(f.get('rescue_teams') || 0),
      equipment: f.getAll('equipment'),
      ambulances: Number(f.get('ambulances') || 0),
      beds: Number(f.get('beds') || 0),
      doctors: Number(f.get('doctors') || 0),
    };
    try {
      await api('/api/team/profile', { method: 'PUT', body: JSON.stringify(body) });
      toast('Team profile saved. Live offers are enabled.');
      $('#teamSetup').hidden = true;
      $('#teamBoard').hidden = false;
      await loadAssignments();
    } catch (error) {
      toast(error.message);
    }
  });
}

if ($('#editProfile')) {
  $('#editProfile').addEventListener('click', async () => {
    const { profile } = await api('/api/team/profile');
    showTeamSetup(profile);
  });
}

if ($('#assignments')) {
  $('#assignments').addEventListener('click', async (event) => {
    const action = event.target.closest('[data-action]');
    const complete = event.target.closest('[data-complete]');
    const completeCleared = event.target.closest('[data-complete-cleared]');
    if (!action && !complete && !completeCleared) return;
    try {
      if (action) {
        await api(`/api/assignments/${encodeURIComponent(action.dataset.id)}/respond`, {
          method: 'POST',
          body: JSON.stringify({ response: action.dataset.action }),
        });
      }
      if (complete) {
        await api(`/api/assignments/${encodeURIComponent(complete.dataset.complete)}/complete`, {
          method: 'POST',
          body: '{}',
        });
      }
      if (completeCleared) {
        await api(`/api/assignments/${encodeURIComponent(completeCleared.dataset.completeCleared)}/complete`, {
          method: 'POST',
          body: JSON.stringify({ road_cleared: true }),
        });
        toast('Task completed and nearby road hazards marked cleared.');
      }
      await loadAssignments();
    } catch (error) {
      toast(error.message);
    }
  });
}

// --- People Messaging & Auth Gate ---
function isPeopleAuthenticated() {
  return Boolean(user && user.role === 'people' && getSessionToken());
}

function savePeopleDraft() {
  if (pageKind !== 'people') return;
  try {
    const draft = {
      message: ($('#requestMessage')?.value || '').trim(),
      location: ($('#requestLocation')?.value || '').trim(),
      latitude: $('#requestLat')?.value || '',
      longitude: $('#requestLon')?.value || '',
    };
    if (draft.message || draft.location) {
      sessionStorage.setItem(DRAFT_REQUEST_KEY, JSON.stringify(draft));
    }
  } catch (_) {}
}

function restorePeopleDraft() {
  if (pageKind !== 'people') return;
  try {
    const raw = sessionStorage.getItem(DRAFT_REQUEST_KEY);
    if (!raw) return;
    const draft = JSON.parse(raw);
    if (draft.location && $('#requestLocation')) $('#requestLocation').value = draft.location;
    if (draft.latitude && draft.longitude && $('#requestLat') && $('#requestLon')) {
      $('#requestLat').value = draft.latitude;
      $('#requestLon').value = draft.longitude;
      if ($('#requestLocationStatus')) $('#requestLocationStatus').textContent = 'Location added';
      if ($('#requestLocationButton')) $('#requestLocationButton').classList.add('located');
    }
    if (draft.message && $('#requestMessage')) $('#requestMessage').value = draft.message;
    sessionStorage.removeItem(DRAFT_REQUEST_KEY);
  } catch (_) {}
}

function redirectToPeopleLogin() {
  savePeopleDraft();
  window.location.href = loginUrlFor('people', '/people.html');
}

function addAssistant(text) {
  appendMessage('assistant', text);
}

function addUser(text, meta = '', senderName = null) {
  appendMessage('user', text, meta, senderName);
}

function appendMessage(kind, text, meta = '', senderName = null) {
  const container = $('#messages');
  if (!container) return;
  const displaySender = senderName || user?.displayName || 'You';
  const avatarText = kind === 'assistant' ? '✳' : escapeHtml(displaySender.slice(0, 1).toUpperCase() || 'Y');
  const node = document.createElement('article');
  node.className = `message ${kind}`;
  node.innerHTML = `<div class="message-avatar">${avatarText}</div><div class="message-content"><div class="bubble">${escapeHtml(text)}</div><small>${kind === 'assistant' ? 'Community Support' : escapeHtml(displaySender)}${meta ? ` · ${escapeHtml(meta)}` : ''}</small></div>`;
  container.append(node);
  container.scrollTop = container.scrollHeight;
}

function friendlyStatus(status) {
  return ({
    offered: 'A nearby team has been notified and is reviewing this request.',
    accepted: 'A team accepted this request and is on it.',
    unmatched: 'No available team matched this request yet. Your request is saved.',
    needs_count: 'How many people need help? Include a number in your message so we can match the right team.',
    needs_human: 'We could not identify whether this is food, rescue, or medical support. Please clarify the type of help.',
    completed: 'The team marked this request complete.',
  })[status] || `Request status: ${status}.`;
}

let pendingClarifyRequest = null;

function setClarifyContext(req) {
  pendingClarifyRequest = req && (req.status === 'needs_count' || req.status === 'needs_human') ? req : null;
  const textarea = $('#requestMessage');
  const locInput = $('#requestLocation');
  if (!textarea) return;
  if (pendingClarifyRequest) {
    textarea.placeholder = pendingClarifyRequest.clarification_question || 'Reply to clarify your request (e.g., "rescue for 12 people")…';
    if (locInput && !locInput.value.trim() && pendingClarifyRequest.location_label) {
      locInput.value = pendingClarifyRequest.location_label;
    }
  } else {
    textarea.placeholder = 'Describe what help is needed…';
  }
}

async function loadRequests() {
  const data = await api('/api/requests/mine');
  const messages = $('#messages');
  if (!messages) return;
  messages.replaceChildren();
  if (data.requests.length) {
    const newest = data.requests[0];
    setClarifyContext(newest);
    for (const item of [...data.requests].reverse()) {
      const timeLabel = parseServerDate(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      addUser(item.raw_message, timeLabel, item.requester_name || user?.displayName);
      if (item.clarification_question && (item.status === 'needs_count' || item.status === 'needs_human')) {
        addAssistant(item.clarification_question);
      } else {
        const splitTeams = Array.isArray(item.assigned_teams) && item.assigned_teams.length > 1
          ? ` Assigned teams: ${item.assigned_teams.map((t) => `${t.display_name} (${t.allocated_count})`).join(', ')}.`
          : item.team_name ? ` Assigned team: ${item.team_name}.` : '';
        addAssistant(`${friendlyStatus(item.status)}${splitTeams}`);
      }
    }
  } else {
    setClarifyContext(null);
    addAssistant('Tell us what support is needed. We’ll identify the request type and notify the closest available team.');
  }
}

function renderPeopleUnauthenticated() {
  if ($('#accessDenied')) $('#accessDenied').hidden = true;
  if ($('#workspace')) $('#workspace').hidden = false;
  if ($('#chatLayout')) $('#chatLayout').hidden = false;
  if ($('#signinButton')) $('#signinButton').hidden = false;
  if ($('#logoutButton')) $('#logoutButton').hidden = true;
  if ($('#notificationButton')) $('#notificationButton').hidden = true;
  if ($('#notificationPanel')) $('#notificationPanel').hidden = true;
  setStatus('People · Guest mode');
  const identityBar = $('#composerIdentity');
  const identityText = $('#composerIdentityText');
  const identityBtn = $('#composerSignInButton');
  if (identityBar && identityText && identityBtn) {
    identityBar.classList.add('guest');
    identityText.textContent = 'Guest mode (this tab) · Send immediately, or sign in to use your account.';
    identityBtn.hidden = false;
  }
  const messages = $('#messages');
  if (messages) {
    messages.replaceChildren();
    addAssistant('Tell us what support is needed. You can send right away as a guest, or sign in to view your saved request history.');
  }
}

async function ensurePeopleSession() {
  const token = getSessionToken();
  if (token) {
    const me = await api('/api/auth/me');
    if (!me.user || me.user.role !== 'people') {
      handleSessionInvalidated(false);
      throw new Error('Only People accounts can send help requests.');
    }
    user = me.user;
    setSessionState(token, user);
    return user;
  }
  const guest = await api('/api/auth/guest', { method: 'POST', body: '{}', skipAuthReset: true });
  setSessionState(guest.sessionToken, guest.user);
  setStatus('People · Guest session');
  if ($('#notificationButton')) $('#notificationButton').hidden = false;
  if ($('#logoutButton')) $('#logoutButton').hidden = false;
  const identityBar = $('#composerIdentity');
  const identityText = $('#composerIdentityText');
  const identityBtn = $('#composerSignInButton');
  if (identityBar && identityText && identityBtn) {
    identityBar.classList.add('guest');
    identityText.innerHTML = `Sending as <b>${escapeHtml(guest.user.displayName)}</b> (this tab only)`;
    identityBtn.hidden = false;
  }
  startEvents();
  return guest.user;
}

if ($('#signinButton')) {
  $('#signinButton').addEventListener('click', redirectToPeopleLogin);
}
if ($('#composerSignInButton')) {
  $('#composerSignInButton').addEventListener('click', redirectToPeopleLogin);
}
if ($('#requestLocationButton')) {
  $('#requestLocationButton').addEventListener('click', async () => {
    const button = $('#requestLocationButton');
    button.disabled = true;
    try {
      const coords = await locate();
      $('#requestLat').value = coords.latitude;
      $('#requestLon').value = coords.longitude;
      $('#requestLocation').value = placeLabel(coords);
      $('#requestLocationStatus').textContent = 'Location added';
      button.classList.add('located');
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  });
}
if ($('#requestLocation')) {
  $('#requestLocation').addEventListener('input', () => {
    $('#requestLat').value = '';
    $('#requestLon').value = '';
    $('#requestLocationStatus').textContent = 'Use location access to dispatch nearby';
  });
}
if ($('#requestForm')) {
  $('#requestForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (user && user.role !== 'people') {
      showAccessDenied('people', user);
      return;
    }
    const location = $('#requestLocation').value.trim();
    const latitude = Number($('#requestLat').value) || 0;
    const longitude = Number($('#requestLon').value) || 0;
    const message = $('#requestMessage').value.trim();
    if (!message) return;
    if (!pendingClarifyRequest && !location) {
      toast('Add a location \u2014 a landmark, village, or road name.');
      return;
    }

    const sendBtn = $('#sendMessageButton');
    if (sendBtn) sendBtn.disabled = true;
    try {
      await ensurePeopleSession();
      const result = pendingClarifyRequest
        ? await api(`/api/requests/${encodeURIComponent(pendingClarifyRequest.id)}/clarify`, {
          method: 'POST',
          body: JSON.stringify({ message }),
        })
        : await api('/api/requests', {
          method: 'POST',
          body: JSON.stringify({ message, location_label: location, latitude, longitude }),
        });
      $('#requestMessage').value = '';
      addUser(message, 'Just now', result.requester?.displayName || user.displayName);
      const replyText = result.clarificationQuestion && (result.status === 'needs_count' || result.status === 'needs_human')
        ? result.clarificationQuestion
        : `${friendlyStatus(result.status)}${result.category ? ` Request type: ${result.category}.` : ''}`;
      addAssistant(replyText);
      await loadRequests();
    } catch (error) {
      if (error.status !== 401) {
        addAssistant(`I couldn't submit that request: ${error.message}`);
      }
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  });
}

// --- Voice Input (Gemini transcription via MediaRecorder) ---
if ($('#micButton')) {
  let mediaRecorder = null;
  let audioChunks = [];
  let isRecording = false;

  const micBtn = $('#micButton');

  micBtn.addEventListener('click', async () => {
    if (isRecording) {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('Voice recording is not supported in this browser or requires HTTPS.');
      return;
    }

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioChunks = [];

      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
      const chosenType = candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) || '';
      mediaRecorder = chosenType ? new MediaRecorder(stream, { mimeType: chosenType }) : new MediaRecorder(stream);

      mediaRecorder.addEventListener('dataavailable', (event) => {
        if (event.data.size > 0) audioChunks.push(event.data);
      });

      mediaRecorder.addEventListener('stop', () => {
        isRecording = false;
        micBtn.classList.remove('listening');
        micBtn.classList.add('processing');
        micBtn.disabled = true;
        micBtn.setAttribute('aria-label', 'Transcribing…');

        stream.getTracks().forEach((track) => track.stop());

        const actualMime = (mediaRecorder.mimeType || chosenType || 'audio/webm').split(';')[0];
        const blob = new Blob(audioChunks, { type: actualMime });
        const reader = new FileReader();

        const resetMic = () => {
          micBtn.classList.remove('processing');
          micBtn.disabled = false;
          micBtn.setAttribute('aria-label', 'Voice input');
        };

        reader.onerror = () => {
          resetMic();
          toast('Could not read recorded audio. Please try again.');
        };

        reader.onloadend = async () => {
          try {
            const base64Audio = String(reader.result || '').split(',')[1] || '';
            const result = await api('/api/transcribe', {
              method: 'POST',
              body: JSON.stringify({
                audio: base64Audio,
                mimeType: actualMime,
              }),
            });
            if (result.text) {
              const textarea = $('#requestMessage');
              const existing = textarea.value.trim();
              textarea.value = existing ? `${existing} ${result.text}` : result.text;
              textarea.focus();
              toast('Voice transcribed — review and send.');
            } else {
              toast('No speech detected. Tap 🎤 and try again.');
            }
          } catch (error) {
            toast(error.message || 'Transcription failed. Please type your request.');
          } finally {
            resetMic();
          }
        };
        reader.readAsDataURL(blob);
      });

      mediaRecorder.start();
      isRecording = true;
      micBtn.classList.add('listening');
      micBtn.setAttribute('aria-label', 'Tap to stop recording');
      toast('Listening… tap 🎤 again when done.');
    } catch (error) {
      if (stream) stream.getTracks().forEach((track) => track.stop());
      if (error.name === 'NotAllowedError') {
        toast('Microphone access denied. Check browser permissions.');
      } else {
        toast('Could not start voice input: ' + error.message);
      }
    }
  });
}

// --- Voice Call Bot (phone-call style conversation) ---
if ($('#callButton') && $('#callOverlay')) {
  let callActive = false;
  let callHistory = [];
  let callTimerInterval = null;
  let callSeconds = 0;
  let callRecorder = null;
  let callStream = null;
  let callMuted = false;
  let callSpeakerOn = false;
  let callLang = 'en-IN';
  let callExtracted = { category: null, location: null, people_count: null, urgency: 'normal' };

  function callSetStatus(text) {
    const el = $('#callStatus');
    if (el) el.textContent = text;
  }

  function callUpdateTimer() {
    callSeconds++;
    const m = String(Math.floor(callSeconds / 60)).padStart(2, '0');
    const s = String(callSeconds % 60).padStart(2, '0');
    const el = $('#callTimer');
    if (el) el.textContent = `${m}:${s}`;
  }

  function callAddTranscript(role, text) {
    const el = $('#callTranscript');
    if (!el) return;
    const line = document.createElement('p');
    line.className = `call-line call-line-${role}`;
    line.textContent = `${role === 'bot' ? '🤖' : '🧑'} ${text}`;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }

  function callSpeak(text, lang) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window)) { resolve(); return; }
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang || 'en-IN';
      utter.rate = 1.0;
      utter.pitch = 1.0;
      utter.volume = callSpeakerOn ? 1.0 : 0.6;
      // Try to pick a voice matching the language
      const voices = window.speechSynthesis.getVoices();
      const preferred = voices.find((v) => v.lang === (lang || 'en-IN'))
        || voices.find((v) => v.lang.startsWith((lang || 'en-IN').split('-')[0]))
        || voices.find((v) => v.lang.startsWith('en'));
      if (preferred) utter.voice = preferred;
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        // Small delay after TTS to avoid recording the tail of bot speech
        setTimeout(resolve, 350);
      };
      utter.onend = done;
      utter.onerror = done;
      window.speechSynthesis.speak(utter);
      // Safety timeout — estimate based on text length + generous buffer
      setTimeout(done, Math.max(text.length * 100, 5000));
    });
  }

  async function callRecordUser() {
    if (callMuted || !callActive) return '';
    callSetStatus('Listening…');
    $('#callPulseWrap')?.classList.add('user-speaking');

    try {
      callStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const chosenType = candidates.find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
      callRecorder = chosenType ? new MediaRecorder(callStream, { mimeType: chosenType }) : new MediaRecorder(callStream);

      // Use AudioContext analyser for silence detection
      let audioCtx = null;
      let analyser = null;
      let silenceStart = 0;
      let hasSpeech = false;
      let silenceCheckInterval = null;

      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const source = audioCtx.createMediaStreamSource(callStream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.3;
        source.connect(analyser);
      } catch (_) {
        // Silence detection not available — will fall back to fixed timeout
      }

      return await new Promise((resolve) => {
        callRecorder.addEventListener('dataavailable', (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        });

        callRecorder.addEventListener('stop', () => {
          $('#callPulseWrap')?.classList.remove('user-speaking');
          if (silenceCheckInterval) clearInterval(silenceCheckInterval);
          if (audioCtx) { try { audioCtx.close(); } catch (_) {} }
          callStream?.getTracks().forEach((t) => t.stop());
          callStream = null;

          if (!chunks.length) { resolve(''); return; }

          callSetStatus('Processing…');
          const mime = (callRecorder.mimeType || chosenType || 'audio/webm').split(';')[0];
          const blob = new Blob(chunks, { type: mime });

          // Skip tiny recordings (< 1KB = almost certainly silence)
          if (blob.size < 1000) { resolve(''); return; }

          const reader = new FileReader();
          reader.onloadend = async () => {
            try {
              const b64 = String(reader.result || '').split(',')[1] || '';
              if (!b64 || b64.length < 100) { resolve(''); return; }
              const result = await api('/api/transcribe', {
                method: 'POST',
                body: JSON.stringify({ audio: b64, mimeType: mime }),
              });
              resolve(result.text || '');
            } catch (err) {
              console.warn('Call transcription error:', err);
              if (err?.status === 503 || err?.status === 502) {
                toast(err.message || 'Voice transcription unavailable right now.');
              }
              resolve('');
            }
          };
          reader.onerror = () => resolve('');
          reader.readAsDataURL(blob);
        });

        // Use timeslice to ensure data is captured progressively
        callRecorder.start(500);

        const recordStart = Date.now();

        // Silence detection: auto-stop after 1.5s of silence following speech
        if (analyser) {
          const dataArray = new Uint8Array(analyser.frequencyBinCount);
          silenceStart = Date.now();

          silenceCheckInterval = setInterval(() => {
            if (!callRecorder || callRecorder.state !== 'recording') {
              clearInterval(silenceCheckInterval);
              return;
            }

            analyser.getByteFrequencyData(dataArray);
            // Calculate average amplitude
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
            const avgAmplitude = sum / dataArray.length;

            if (avgAmplitude > 12) {
              // Speech detected
              hasSpeech = true;
              silenceStart = Date.now();
            }

            const elapsed = Date.now() - recordStart;
            const silenceDuration = Date.now() - silenceStart;

            // Auto-stop conditions:
            // 1. After speech detected + 1.8s silence = user finished talking
            // 2. No speech after 6s = nothing to hear
            // 3. Hard max at 15s
            if ((hasSpeech && silenceDuration > 1800) ||
                (!hasSpeech && elapsed > 6000) ||
                elapsed > 15000) {
              if (callRecorder && callRecorder.state === 'recording') {
                callRecorder.stop();
              }
              clearInterval(silenceCheckInterval);
            }
          }, 150);
        } else {
          // Fallback: no AudioContext, use fixed timeout
          setTimeout(() => {
            if (callRecorder && callRecorder.state === 'recording') {
              callRecorder.stop();
            }
          }, 10000);
        }
      });
    } catch (err) {
      console.warn('Call recording error:', err);
      $('#callPulseWrap')?.classList.remove('user-speaking');
      return '';
    }
  }

  async function callConversationLoop() {
    // Bot greeting
    const greeting = 'Hello, this is Community Support. What kind of help do you need?';
    callHistory.push({ role: 'bot', text: greeting });
    callAddTranscript('bot', greeting);
    callSetStatus('Bot speaking…');
    $('#callPulseWrap')?.classList.add('bot-speaking');
    await callSpeak(greeting);
    $('#callPulseWrap')?.classList.remove('bot-speaking');

    while (callActive) {
      // Record user
      const userText = await callRecordUser();
      if (!callActive) break;

      if (!userText.trim()) {
        const retry = "I didn't hear anything. Could you please repeat?";
        callHistory.push({ role: 'bot', text: retry });
        callAddTranscript('bot', retry);
        callSetStatus('Bot speaking…');
        $('#callPulseWrap')?.classList.add('bot-speaking');
        await callSpeak(retry, callLang);
        $('#callPulseWrap')?.classList.remove('bot-speaking');
        continue;
      }

      callHistory.push({ role: 'user', text: userText });
      callAddTranscript('user', userText);
      callSetStatus('Thinking…');

      // Send to voice-chat endpoint
      try {
        const result = await api('/api/voice-chat', {
          method: 'POST',
          body: JSON.stringify({ history: callHistory }),
        });

        // Update extracted fields
        if (result.category) callExtracted.category = result.category;
        if (result.location) callExtracted.location = result.location;
        if (result.people_count) callExtracted.people_count = result.people_count;
        if (result.urgency) callExtracted.urgency = result.urgency;
        if (result.language) callLang = result.language;

        const botReply = result.reply || "Thank you. Let me process that.";
        callHistory.push({ role: 'bot', text: botReply });
        callAddTranscript('bot', botReply);
        callSetStatus('Bot speaking…');
        $('#callPulseWrap')?.classList.add('bot-speaking');
        await callSpeak(botReply, callLang);
        $('#callPulseWrap')?.classList.remove('bot-speaking');

        if (result.complete && callExtracted.category && callExtracted.location && callExtracted.people_count) {
          // Auto-submit the request
          callSetStatus('Submitting your request…');
          try {
            await ensurePeopleSession();

            // Try to get device coordinates
            let lat = 0, lon = 0;
            try {
              const coords = await locate();
              lat = coords.latitude;
              lon = coords.longitude;
            } catch (_) {
              // Use Wayanad center as fallback
              lat = 11.6854;
              lon = 76.1320;
            }

            await api('/api/requests', {
              method: 'POST',
              body: JSON.stringify({
                message: `[Voice call] ${callExtracted.category} request: ${callExtracted.people_count} people at ${callExtracted.location}. Urgency: ${callExtracted.urgency}.`,
                location_label: callExtracted.location,
                latitude: lat,
                longitude: lon,
              }),
            });

            const doneMessages = {
              'ta-IN': 'உங்கள் கோரிக்கை பதிவு செய்யப்பட்டது. விரைவில் ஒரு குழு நியமிக்கப்படும். இப்போது அழைப்பை நிறுத்தலாம்.',
              'ml-IN': 'നിങ്ങളുടെ അഭ്യർത്ഥന സമർപ്പിച്ചു. ഉടൻ ഒരു ടീമിനെ നിയോഗിക്കും. ഇപ്പോൾ കോൾ അവസാനിപ്പിക്കാം.',
              'hi-IN': 'आपका अनुरोध दर्ज हो गया है। जल्द ही एक टीम भेजी जाएगी। अब आप कॉल समाप्त कर सकते हैं।',
              'kn-IN': 'ನಿಮ್ಮ ವಿನಂತಿ ಸಲ್ಲಿಸಲಾಗಿದೆ. ಶೀಘ್ರದಲ್ಲೇ ತಂಡವನ್ನು ನಿಯೋಜಿಸಲಾಗುವುದು. ಈಗ ಕರೆ ಕೊನೆಗೊಳಿಸಬಹುದು.',
              'te-IN': 'మీ అభ్యర్థన సమర్పించబడింది. త్వరలో ఒక బృందం నియమించబడుతుంది. ఇప్పుడు కాల్ ముగించవచ్చు.',
            };
            const done = doneMessages[callLang] || 'Your request has been submitted. A team will be assigned shortly. You can end this call now.';
            callHistory.push({ role: 'bot', text: done });
            callAddTranscript('bot', done);
            callSetStatus('Request submitted ✓');
            $('#callPulseWrap')?.classList.add('bot-speaking');
            await callSpeak(done, callLang);
            $('#callPulseWrap')?.classList.remove('bot-speaking');

            // Refresh chat messages
            if (typeof loadRequests === 'function') loadRequests().catch(() => {});
          } catch (err) {
            const errMsg = 'I could not submit your request right now. Please try using the text form instead.';
            callAddTranscript('bot', errMsg);
            await callSpeak(errMsg, callLang);
          }
          break;
        }
      } catch (err) {
        const errMsg = "Sorry, I'm having trouble. Could you say that again?";
        callHistory.push({ role: 'bot', text: errMsg });
        callAddTranscript('bot', errMsg);
        callSetStatus('Bot speaking…');
        $('#callPulseWrap')?.classList.add('bot-speaking');
        await callSpeak(errMsg, callLang);
        $('#callPulseWrap')?.classList.remove('bot-speaking');
      }
    }
  }

  function startCall() {
    callActive = true;
    callHistory = [];
    callSeconds = 0;
    callExtracted = { category: null, location: null, people_count: null, urgency: 'normal' };
    callMuted = false;
    callLang = 'en-IN';

    $('#callOverlay').hidden = false;
    $('#callTimer').textContent = '00:00';
    $('#callTranscript').innerHTML = '';
    $('#callMuteBtn')?.classList.remove('active');
    callTimerInterval = setInterval(callUpdateTimer, 1000);

    // Load voices (needed for some browsers)
    if ('speechSynthesis' in window) window.speechSynthesis.getVoices();

    callConversationLoop();
  }

  function endCall() {
    callActive = false;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    if (callRecorder && callRecorder.state === 'recording') {
      try { callRecorder.stop(); } catch (_) {}
    }
    callRecorder = null;
    if (callStream) {
      callStream.getTracks().forEach((t) => t.stop());
      callStream = null;
    }
    clearInterval(callTimerInterval);
    $('#callOverlay').hidden = true;
  }

  $('#callButton').addEventListener('click', () => {
    if (!callActive) startCall();
  });

  $('#callEndBtn').addEventListener('click', endCall);

  $('#callMuteBtn')?.addEventListener('click', () => {
    callMuted = !callMuted;
    $('#callMuteBtn').classList.toggle('active', callMuted);
    $('#callMuteBtn').querySelector('span').textContent = callMuted ? 'Unmute' : 'Mute';
  });

  $('#callSpeakerBtn')?.addEventListener('click', () => {
    callSpeakerOn = !callSpeakerOn;
    $('#callSpeakerBtn').classList.toggle('active', callSpeakerOn);
    $('#callSpeakerBtn').querySelector('span').textContent = callSpeakerOn ? 'Speaker On' : 'Speaker';
  });
}

// --- Live Notifications via fetch() SSE (supports tab-isolated Bearer token) ---
function startEvents() {
  stopEvents();
  const token = getSessionToken();
  if (!token || !user) return;
  const controller = new AbortController();
  streamController = controller;

  (async () => {
    try {
      const response = await fetch('/api/events', {
        credentials: 'omit',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Session-Isolation': 'tab',
          Accept: 'text/event-stream',
        },
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        handleSessionInvalidated(false);
        return;
      }
      if (!response.ok || !response.body) {
        throw new Error('SSE unavailable');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          handleSseFrame(frame);
        }
      }
      if (!controller.signal.aborted && getSessionToken()) {
        streamReconnectTimer = setTimeout(startEvents, 3000);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      if (getSessionToken()) {
        streamReconnectTimer = setTimeout(startEvents, 3000);
      }
    }
  })();
}

function handleSseFrame(frame) {
  if (!frame || frame.startsWith(':')) return;
  let eventName = 'message';
  const dataLines = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (eventName !== 'notification' || !dataLines.length || !user) return;
  try {
    const item = JSON.parse(dataLines.join('\n'));
    const payload = item.payload || {};
    addNotification(item, true);
    if (user.role === 'people' && pageKind === 'people') {
      if (item.type === 'request.clarification') addAssistant(payload.question || friendlyStatus(payload.status));
      else if (item.type === 'request.offered') addAssistant(`A nearby ${payload.teamName || 'team'} is reviewing the request (${payload.distanceKm} km away).`);
      else if (item.type.startsWith('request.')) addAssistant(friendlyStatus(payload.status || item.type.split('.').at(-1)));
      loadRequests().catch(() => {});
    } else if (user.role === 'local_officer' && pageKind === 'protected') {
      if (item.type === 'officer.reported' || item.type === 'hazard.cleared') {
        toast(item.type === 'hazard.cleared' ? `Hazard near ${payload.locationLabel || 'Wayanad'} cleared.` : `New ${payload.hazardType || 'hazard'} report added to the Wayanad map.`);
        loadOfficerReports().catch(() => {});
      } else if (item.type === 'cluster.escalated') {
        toast(`Cluster alert near ${payload.locationLabel || 'Wayanad'} (${payload.count} incidents).`);
        loadOfficerReports().catch(() => {});
      } else if (item.type === 'hazard.stale_check') {
        toast(payload.message || 'Please confirm whether an older hazard is cleared.');
        loadOfficerReports().catch(() => {});
      }
    } else if (['food', 'rescue', 'hospital'].includes(user.role) && pageKind === 'protected') {
      if (item.type === 'assignment.offered') {
        toast(payload.routeAdvisories?.length ? 'New help request received (with route advisory).' : 'New nearby help request received.');
        loadAssignments().catch(() => {});
      } else if (item.type === 'route.advisory' || item.type === 'hazard.cleared') {
        toast(item.type === 'hazard.cleared' ? `Hazard near ${payload.locationLabel || 'destination'} cleared.` : `Route advisory near ${payload.locationLabel || 'destination'}: ${payload.hazardType || 'hazard'} reported.`);
        loadAssignments().catch(() => {});
      } else if (item.type.startsWith('assignment.')) {
        loadAssignments().catch(() => {});
      }
    }
  } catch (_) {}
}

// --- Access Denied & Workspace Entry ---
function showAccessDenied(requiredRole, currentUser) {
  if ($('#workspace')) $('#workspace').hidden = true;
  if ($('#accessDenied')) $('#accessDenied').hidden = false;
  if ($('#logoutButton')) $('#logoutButton').hidden = false;
  if ($('#signinButton')) $('#signinButton').hidden = true;
  if ($('#notificationButton')) $('#notificationButton').hidden = true;
  setStatus(`${currentUser.displayName} · ${roleLabel(currentUser.role)}`);
  const msg = $('#accessDeniedMessage');
  if (msg) {
    msg.textContent = `You are signed in as ${currentUser.displayName} (${roleLabel(currentUser.role)}). This page is restricted to ${roleLabel(requiredRole)} accounts.`;
  }
  if ($('#goOwnWorkspace')) {
    $('#goOwnWorkspace').textContent = `Go to ${roleLabel(currentUser.role)} workspace`;
    $('#goOwnWorkspace').onclick = () => {
      window.location.href = rolePagePath(currentUser.role);
    };
  }
  if ($('#switchAccountButton')) {
    $('#switchAccountButton').onclick = () => {
      performLogout(loginUrlFor(requiredRole, window.location.pathname));
    };
  }
}

async function enterPeopleWorkspace(nextUser) {
  user = nextUser;
  if ($('#accessDenied')) $('#accessDenied').hidden = true;
  if ($('#workspace')) $('#workspace').hidden = false;
  if ($('#chatLayout')) $('#chatLayout').hidden = false;
  if ($('#signinButton')) $('#signinButton').hidden = !user.isGuest;
  if ($('#logoutButton')) $('#logoutButton').hidden = false;
  if ($('#notificationButton')) $('#notificationButton').hidden = false;
  setStatus(user.isGuest ? 'People · Guest session' : `${user.displayName} · ${roleLabel(user.role)}`);
  const identityBar = $('#composerIdentity');
  const identityText = $('#composerIdentityText');
  const identityBtn = $('#composerSignInButton');
  if (identityBar && identityText && identityBtn) {
    if (user.isGuest) {
      identityBar.classList.add('guest');
      identityText.innerHTML = `Sending as <b>${escapeHtml(user.displayName)}</b> (this tab only) · Sign in to use your account.`;
      identityBtn.hidden = false;
    } else {
      identityBar.classList.remove('guest');
      identityText.innerHTML = `Signed in as <b>${escapeHtml(user.displayName)}</b> (${escapeHtml(user.email)})`;
      identityBtn.hidden = true;
    }
  }
  startEvents();
  loadNotifications().catch(() => {});
  await loadRequests();
  restorePeopleDraft();
}

async function enterProtectedWorkspace(nextUser) {
  user = nextUser;
  if ($('#accessDenied')) $('#accessDenied').hidden = true;
  if ($('#workspace')) $('#workspace').hidden = false;
  if ($('#logoutButton')) $('#logoutButton').hidden = false;
  if ($('#notificationButton')) $('#notificationButton').hidden = false;
  setStatus(`${user.displayName} · ${roleLabel(user.role)}`);
  $('#workspaceEyebrow').textContent = roleLabel(user.role).toUpperCase();
  startEvents();
  loadNotifications().catch(() => {});
  if (user.role === 'local_officer') {
    $('#workspaceTitle').textContent = 'Local officer field desk';
    $('#officerBoard').hidden = false;
    initOfficerMap();
    await loadOfficerReports();
  } else {
    $('#workspaceTitle').textContent = 'Your response workspace';
    $('#teamBoard').hidden = false;
    const { profile } = await api('/api/team/profile');
    if (profile) {
      $('#teamSetup').hidden = true;
      await loadAssignments();
    } else {
      showTeamSetup();
    }
  }
}

// --- Chooser Page (`index.html`) ---
function renderChooserState() {
  const banner = $('#sessionBanner');
  if (!banner) return;
  if (user) {
    banner.hidden = false;
    $('#sessionBannerText').textContent = `Signed in in this tab as ${user.displayName} (${roleLabel(user.role)})`;
    if ($('#logoutButton')) $('#logoutButton').hidden = false;
    if ($('#notificationButton')) $('#notificationButton').hidden = false;
    setStatus(`${user.displayName} · ${roleLabel(user.role)}`);
  } else {
    banner.hidden = true;
    if ($('#logoutButton')) $('#logoutButton').hidden = true;
    if ($('#notificationButton')) $('#notificationButton').hidden = true;
    if ($('#notificationPanel')) $('#notificationPanel').hidden = true;
    setStatus('Choose a workspace');
  }
}

if (pageKind === 'chooser') {
  document.querySelectorAll('.role-card').forEach((button) => {
    button.addEventListener('click', () => {
      const role = button.dataset.role;
      const targetPage = rolePagePath(role);
      if (role === 'people') {
        window.location.href = targetPage;
      } else if (user && user.role === role) {
        window.location.href = targetPage;
      } else {
        window.location.href = loginUrlFor(role, targetPage);
      }
    });
  });
  if ($('#continueWorkspaceButton')) {
    $('#continueWorkspaceButton').addEventListener('click', () => {
      if (user) window.location.href = rolePagePath(user.role);
    });
  }
  if ($('#bannerLogoutButton')) {
    $('#bannerLogoutButton').addEventListener('click', () => performLogout());
  }
}

// --- Login Page (`login.html`) ---
function selectLoginRole(role) {
  if (!roles[role]) return;
  selectedRole = role;
  signupMode = false;
  $('#authEyebrow').textContent = `${roleLabel(selectedRole).toUpperCase()} WORKSPACE`;
  $('#authTitle').textContent = 'Welcome back.';
  $('#authForm').elements.display_name.closest('label').hidden = true;
  $('#authForm').elements.display_name.required = false;
  $('#inviteField').hidden = true;
  $('#authSubmit').textContent = 'Sign in';
  $('#switchAuth').textContent = 'New here? Create an account';
  if ($('#roleView')) $('#roleView').hidden = true;
  if ($('#authView')) $('#authView').hidden = false;
  setStatus(`${roleLabel(selectedRole)} sign in`);
  $('#authForm').elements.email.focus();
  document.title = `${roleLabel(selectedRole)} sign in · Community Support`;
}

function renderLoginPage(activeUser) {
  const params = new URLSearchParams(window.location.search);
  const paramRole = params.get('role');
  const nextRaw = params.get('next');
  const role = roles[paramRole] ? paramRole : null;

  if (activeUser && !activeUser.isGuest && role && activeUser.role === role) {
    window.location.replace(sanitizeNextUrl(nextRaw, role));
    return;
  }

  if (!role) {
    if ($('#roleView')) $('#roleView').hidden = false;
    if ($('#authView')) $('#authView').hidden = true;
    setStatus(activeUser ? `${activeUser.displayName} · ${roleLabel(activeUser.role)}` : 'Choose a role');
    if ($('#logoutButton')) $('#logoutButton').hidden = !activeUser;
    return;
  }

  selectLoginRole(role);
  if ($('#logoutButton')) $('#logoutButton').hidden = !activeUser;
  const notice = $('#sessionNotice');
  if (notice) {
    if (activeUser && activeUser.role !== role) {
      notice.hidden = false;
      $('#sessionNoticeText').textContent = `Signed in as ${activeUser.displayName} (${roleLabel(activeUser.role)}). Signing in as ${roleLabel(role)} will replace this tab's session.`;
      $('#noticeContinueButton').onclick = () => {
        window.location.href = rolePagePath(activeUser.role);
      };
      $('#noticeLogoutButton').onclick = () => performLogout();
    } else {
      notice.hidden = true;
    }
  }
}

if (pageKind === 'login') {
  const params = new URLSearchParams(window.location.search);
  const nextRaw = params.get('next');

  document.querySelectorAll('.role-card').forEach((button) => {
    button.addEventListener('click', () => {
      const role = button.dataset.role;
      window.location.href = loginUrlFor(role, nextRaw || rolePagePath(role));
    });
  });

  if ($('#backRoles')) {
    $('#backRoles').addEventListener('click', () => {
      window.location.href = '/';
    });
  }
  if ($('#switchAuth')) {
    $('#switchAuth').addEventListener('click', () => {
      signupMode = !signupMode;
      $('#authTitle').textContent = signupMode ? 'Create your account.' : 'Welcome back.';
      $('#authForm').elements.display_name.closest('label').hidden = !signupMode;
      $('#authForm').elements.display_name.required = signupMode;
      $('#authForm').elements.password.autocomplete = signupMode ? 'new-password' : 'current-password';
      $('#inviteField').hidden = !signupMode || selectedRole === 'people';
      $('#authSubmit').textContent = signupMode ? 'Create account' : 'Sign in';
      $('#switchAuth').textContent = signupMode ? 'Already registered? Sign in' : 'New here? Create an account';
    });
  }
  if ($('#togglePassword')) {
    $('#togglePassword').addEventListener('click', () => {
      const input = $('#authForm').elements.password;
      const showing = input.type === 'password';
      input.type = showing ? 'text' : 'password';
      $('#togglePassword').setAttribute('aria-label', showing ? 'Hide password' : 'Show password');
      $('#togglePassword').setAttribute('aria-pressed', String(showing));
    });
  }
  if ($('#authForm')) {
    $('#authForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!selectedRole || !roles[selectedRole]) {
        toast('Choose a valid role first.');
        return;
      }
      const form = new FormData(event.currentTarget);
      const body = {
        role: selectedRole,
        email: String(form.get('email') || '').trim(),
        password: String(form.get('password') || ''),
      };
      if (signupMode) {
        Object.assign(body, {
          display_name: String(form.get('display_name') || '').trim(),
          invite_code: String(form.get('invite_code') || ''),
        });
      }
      $('#authSubmit').disabled = true;
      try {
        const data = await api(`/api/auth/${signupMode ? 'signup' : 'login'}`, {
          method: 'POST',
          body: JSON.stringify(body),
          skipAuthReset: true,
        });
        setSessionState(data.sessionToken, data.user);
        const dest = sanitizeNextUrl(nextRaw, data.user.role);
        window.location.replace(dest);
      } catch (error) {
        toast(error.message);
      } finally {
        $('#authSubmit').disabled = false;
      }
    });
  }
}

// --- Session Verification & Page Initialization ---
async function verifyActiveSession() {
  const token = getSessionToken();
  if (!token) {
    clearSessionState();
    return null;
  }
  try {
    const data = await api('/api/auth/me', { skipAuthReset: true });
    if (!data?.user) {
      clearSessionState();
      return null;
    }
    setSessionState(token, data.user);
    return data.user;
  } catch (_) {
    clearSessionState();
    return null;
  }
}

async function initPage() {
  lastAuthSyncAt = Date.now();
  const activeUser = await verifyActiveSession();

  if (pageKind === 'chooser') {
    renderChooserState();
    if (activeUser) {
      startEvents();
      loadNotifications().catch(() => {});
    }
    return;
  }

  if (pageKind === 'login') {
    renderLoginPage(activeUser);
    return;
  }

  if (pageKind === 'people') {
    if (!activeUser) {
      renderPeopleUnauthenticated();
      return;
    }
    if (activeUser.role !== 'people') {
      showAccessDenied('people', activeUser);
      return;
    }
    await enterPeopleWorkspace(activeUser);
    return;
  }

  if (pageKind === 'protected') {
    if (!activeUser) {
      window.location.replace(loginUrlFor(defaultRole, window.location.pathname));
      return;
    }
    if (activeUser.role !== defaultRole) {
      showAccessDenied(defaultRole, activeUser);
      return;
    }
    await enterProtectedWorkspace(activeUser);
  }
}

async function syncAuthOnResume(force = false) {
  if (pageKind === 'login') return;
  const now = Date.now();
  if (!force && now - lastAuthSyncAt < 2000) return;
  lastAuthSyncAt = now;

  const hadUser = user;
  const activeUser = await verifyActiveSession();
  if (hadUser && !activeUser) {
    handleSessionInvalidated(false);
  } else if (hadUser && activeUser && (hadUser.id !== activeUser.id || hadUser.role !== activeUser.role)) {
    window.location.reload();
  }
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    initPage();
  }
});
window.addEventListener('focus', () => {
  syncAuthOnResume(false);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    syncAuthOnResume(false);
  }
});

initPage();
