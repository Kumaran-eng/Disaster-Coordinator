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

function setButtonLoading(button, loading, loadingLabel = null) {
  if (!button) return;
  if (loading) {
    if (button.dataset.loadingPrevLabel === undefined) {
      button.dataset.loadingPrevLabel = button.getAttribute('aria-label') || '';
    }
    button.disabled = true;
    button.classList.add('is-loading');
    button.setAttribute('aria-busy', 'true');
    if (loadingLabel) button.setAttribute('aria-label', loadingLabel);
  } else {
    button.disabled = false;
    button.classList.remove('is-loading');
    button.removeAttribute('aria-busy');
    if (button.dataset.loadingPrevLabel !== undefined) {
      if (button.dataset.loadingPrevLabel) button.setAttribute('aria-label', button.dataset.loadingPrevLabel);
      else button.removeAttribute('aria-label');
      delete button.dataset.loadingPrevLabel;
    }
  }
}

async function withButtonLoading(button, task, loadingLabel = null) {
  if (button?.disabled) return;
  setButtonLoading(button, true, loadingLabel);
  try {
    return await task();
  } finally {
    setButtonLoading(button, false);
  }
}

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
  $('#logoutButton').addEventListener('click', () => withButtonLoading($('#logoutButton'), () => performLogout(), 'Signing out…'));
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
    radius: 34, blur: 20, maxZoom: 14, max: 1.0, minOpacity: 0.42,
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
  const activeReports = reports.filter((r) => (r.status || 'active') !== 'cleared');
  officerReports = activeReports;
  const count = activeReports.length;
  $('#officerReportCount').textContent = `${count} ${count === 1 ? 'report' : 'reports'}`;
  const list = $('#officerReportList');
  list.replaceChildren();
  $('#officerReportsEmpty').hidden = count > 0;
  if (officerMap) {
    if (officerHeat) officerHeat.setLatLngs(activeReports.map((r) => [Number(r.latitude), Number(r.longitude), officerSeverityWeight(r.severity)]));
    officerReportMarkers.clearLayers();
    for (const report of activeReports) {
      const marker = L.circleMarker([Number(report.latitude), Number(report.longitude)], {
        radius: 8,
        color: '#fffefa',
        weight: 2,
        fillColor: officerSeverityColor(report.severity),
        fillOpacity: 0.95,
      });
      const popup = document.createElement('div');
      const title = document.createElement('strong');
      const detail = document.createElement('p');
      const place = document.createElement('small');
      title.textContent = `${report.hazard_type.replaceAll('_', ' ')} · ${report.severity}`;
      detail.textContent = report.raw_message;
      place.textContent = report.location_label;
      popup.append(title, detail, place);
      marker.bindPopup(popup).addTo(officerReportMarkers);
    }
  }
  for (const report of activeReports.slice(0, 20)) {
    const status = report.status || 'active';
    const row = document.createElement('li');
    row.className = 'officer-report-row';
    const button = document.createElement('button');
    const heading = document.createElement('span');
    const text = document.createElement('span');
    const meta = document.createElement('small');
    button.type = 'button';
    button.className = 'officer-report-item';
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
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'secondary-button clear-hazard-button';
    clearBtn.dataset.clearReport = report.id;
    clearBtn.textContent = 'Mark cleared';
    row.append(clearBtn);
    list.append(row);
  }
}

async function loadOfficerReports() {
  const { reports } = await api('/api/officer/reports');
  renderOfficerReports(reports);
}

if ($('#officerUseLocation')) {
  $('#officerUseLocation').addEventListener('click', () => withButtonLoading($('#officerUseLocation'), async () => {
    try {
      const coords = await locate();
      setOfficerPoint(coords.latitude, coords.longitude, 'Current device location', 'manual');
    } catch (error) {
      toast(error.message);
    }
  }, 'Getting location…'));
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

  if ($('#officerQuickTypes')) {
    $('#officerQuickTypes').addEventListener('click', (event) => {
      const chip = event.target.closest('.field-chip');
      if (!chip) return;
      $('#officerQuickTypes').querySelectorAll('.field-chip').forEach((el) => el.classList.toggle('is-selected', el === chip));
      const loc = officerFormEl.elements.location_label.value.trim();
      const tpl = chip.dataset.hazardTemplate || '';
      officerFormEl.elements.message.value = loc ? `${tpl}${loc}.` : tpl;
      if (!loc) officerFormEl.elements.location_label.focus();
      else officerFormEl.elements.message.focus();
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
    await withButtonLoading(button, async () => {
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
        const selectedSeverity = String(values.get('severity') || '').trim();
        const { report } = await api('/api/officer/reports', {
          method: 'POST',
          body: JSON.stringify({
            message: values.get('message'),
            location_label: locationText,
            latitude: lat,
            longitude: lon,
            ...(selectedSeverity ? { severity: selectedSeverity } : {}),
          }),
        });
        form.elements.message.value = '';
        form.elements.location_label.value = '';
        form.elements.latitude.value = '';
        form.elements.longitude.value = '';
        const autoSev = form.querySelector('input[name="severity"][value=""]');
        if (autoSev) autoSev.checked = true;
        $('#officerQuickTypes')?.querySelectorAll('.field-chip').forEach((el) => el.classList.remove('is-selected'));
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
      }
    }, 'Submitting report…');
  });
}

if ($('#officerReportList')) {
  $('#officerReportList').addEventListener('click', async (event) => {
    const clearBtn = event.target.closest('[data-clear-report]');
    if (clearBtn) {
      await withButtonLoading(clearBtn, async () => {
        try {
          await api(`/api/officer/reports/${encodeURIComponent(clearBtn.dataset.clearReport)}/status`, {
            method: 'POST',
            body: JSON.stringify({ status: 'cleared' }),
          });
          toast('Hazard marked cleared. Active teams updated.');
          await loadOfficerReports();
        } catch (err) {
          toast(err.message);
        }
      }, 'Clearing…');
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
  if ($('#teamWelcome')) $('#teamWelcome').hidden = true;
  if ($('#teamGuidedChat')) $('#teamGuidedChat').hidden = true;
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

// Shared translucent charcoal-sage option picker renderer
function renderGlassPicker(containerEl, titleEl, optionsEl, title, choices, onSelect) {
  if (!containerEl || !titleEl || !optionsEl) return;
  titleEl.textContent = title;
  optionsEl.replaceChildren();
  choices.forEach((choice) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'answer-option';
    btn.innerHTML = `<span class="option-mark">${escapeHtml(choice.mark || '+')}</span>`
      + `<span class="option-copy"><strong>${escapeHtml(choice.label)}</strong>`
      + `<small>${escapeHtml(choice.detail || 'Choose this option')}</small></span>`
      + `<span class="option-check" aria-hidden="true">✓</span>`;
    btn.addEventListener('click', () => onSelect(choice));
    optionsEl.append(btn);
  });
  containerEl.hidden = false;
}

// --- Guided Conversational Setup for Teams (Food / Rescue / Hospital) ---
const teamGuidedState = { queue: [], current: null, data: {}, lat: 0, lon: 0, active: false };

function showTeamWelcome() {
  if (!$('#teamWelcome')) { showTeamSetup(); return; }
  $('#teamWelcome').hidden = false;
  if ($('#teamGuidedChat')) $('#teamGuidedChat').hidden = true;
  $('#teamSetup').hidden = true;
  $('#teamBoard').hidden = true;
}

function appendGuidedMessage(container, kind, text) {
  if (!container) return;
  const avatarText = kind === 'assistant' ? '✳' : escapeHtml((user?.displayName || 'U').slice(0, 1).toUpperCase());
  const node = document.createElement('article');
  node.className = `message ${kind}`;
  node.innerHTML = `<div class="message-avatar">${avatarText}</div><div class="message-content"><div class="bubble">${escapeHtml(text)}</div><small>${kind === 'assistant' ? 'Community Support' : escapeHtml(user?.displayName || 'You')}</small></div>`;
  container.append(node);
  container.scrollTop = container.scrollHeight;
}

function appendTeamMessage(kind, text) {
  appendGuidedMessage($('#teamGuidedMessages'), kind, text);
}

const officerGuidedState = { queue: [], current: null, data: {}, lat: 0, lon: 0, active: false };

function updateWorkspaceModeTabs(mode) {
  const sw = $('#workspaceModeSwitch');
  if (!sw) return;
  sw.hidden = false;
  const isChat = mode === 'chat';
  if ($('#tabModeChat')) {
    $('#tabModeChat').classList.toggle('is-active', isChat);
    $('#tabModeChat').setAttribute('aria-selected', String(isChat));
  }
  if ($('#tabModeWork')) {
    $('#tabModeWork').classList.toggle('is-active', !isChat);
    $('#tabModeWork').setAttribute('aria-selected', String(!isChat));
  }
}

async function switchWorkspaceMode(mode) {
  updateWorkspaceModeTabs(mode);
  if (user?.role === 'local_officer') {
    if (mode === 'chat') {
      if ($('#officerBoard')) $('#officerBoard').hidden = true;
      if ($('#officerGuidedChat')) $('#officerGuidedChat').hidden = false;
      startGuidedOfficerChat();
    } else {
      officerGuidedState.active = false;
      if ($('#officerGuidedChat')) $('#officerGuidedChat').hidden = true;
      if ($('#officerBoard')) $('#officerBoard').hidden = false;
      setTimeout(() => officerMap?.invalidateSize(), 60);
    }
    return;
  }
  if (mode === 'chat') {
    let existing = null;
    try {
      const res = await api('/api/team/profile');
      existing = res.profile || null;
    } catch (_) {}
    startGuidedTeamSetup(user?.role || defaultRole, existing);
  } else {
    teamGuidedState.active = false;
    if ($('#teamGuidedChat')) $('#teamGuidedChat').hidden = true;
    const res = await api('/api/team/profile').catch(() => ({ profile: null }));
    if (res.profile) {
      if ($('#teamWelcome')) $('#teamWelcome').hidden = true;
      $('#teamSetup').hidden = true;
      $('#teamBoard').hidden = false;
      updateWorkspaceModeTabs('work');
      await loadAssignments();
    } else {
      showTeamWelcome();
    }
  }
}

function teamGuidedQueueFor(role) {
  const availStep = {
    key: 'available',
    prompt: 'Are you currently available to receive incoming assignments?',
    title: 'Assignment availability',
    boolean: true,
    choices: [
      { label: 'Available right now', value: true, mark: '✓', detail: 'Accept incoming dispatch offers' },
      { label: 'Paused / unavailable', value: false, mark: '⏸', detail: 'Save capacity without new offers' },
    ],
  };
  const locStep = {
    key: 'location_label',
    prompt: 'Where is your team currently based?',
    title: 'Base location in Wayanad',
    isLocation: true,
    choices: [
      { label: 'Kalpetta', value: 'Kalpetta, Wayanad', mark: 'K', detail: 'District headquarters' },
      { label: 'Meppadi', value: 'Meppadi, Wayanad', mark: 'M', detail: 'Meppadi / Chooralmala corridor' },
      { label: 'Sulthan Bathery', value: 'Sulthan Bathery, Wayanad', mark: 'SB', detail: 'East Wayanad hub' },
      { label: 'Mananthavady', value: 'Mananthavady, Wayanad', mark: 'MN', detail: 'North Wayanad hub' },
      { label: 'Other location (type landmark)', custom: true, mark: '+', detail: 'Type place or tap Use GPS' },
    ],
  };
  if (role === 'food') {
    return [
      {
        key: 'food_people',
        prompt: 'How many people can your team supply food for right now?',
        title: 'Food supply capacity',
        numeric: true,
        choices: [
          { label: '50 people', value: 50, mark: '50', detail: 'Small kitchen / pack batch' },
          { label: '100 people', value: 100, mark: '100', detail: 'Medium community kitchen' },
          { label: '200 people', value: 200, mark: '200', detail: 'Large relief kitchen' },
          { label: 'Other (type exact count)', custom: true, mark: '#', detail: 'Enter your exact number' },
        ],
      },
      locStep,
      availStep,
    ];
  }
  if (role === 'rescue') {
    return [
      {
        key: 'rescue_teams',
        prompt: 'How many active rescue squads do you have ready?',
        title: 'Rescue squad count',
        numeric: true,
        choices: [
          { label: '1 squad', value: 1, mark: '1', detail: 'Single rapid squad' },
          { label: '2 squads', value: 2, mark: '2', detail: 'Two concurrent squads' },
          { label: '4 squads', value: 4, mark: '4', detail: 'Multi-zone team' },
          { label: 'Other (type exact count)', custom: true, mark: '#', detail: 'Enter squad count' },
        ],
      },
      {
        key: 'equipment',
        prompt: 'What primary rescue equipment does your team carry?',
        title: 'Rescue equipment',
        choices: [
          { label: 'Boats', value: ['Boats'], mark: 'B', detail: 'Flood & water rescue' },
          { label: 'Rescue Radar', value: ['Rescue Radar'], mark: 'R', detail: 'Structural / rubble search' },
          { label: 'Boats & Rescue Radar', value: ['Boats', 'Rescue Radar'], mark: 'B+', detail: 'All-hazard gear' },
          { label: 'Ropes & Harnesses', value: ['Ropes & Harnesses', 'Medical Kit'], mark: 'H', detail: 'Hill / stranded rescue' },
          { label: 'Other (type equipment)', custom: true, mark: '+', detail: 'Enter custom gear' },
        ],
      },
      locStep,
      availStep,
    ];
  }
  return [
    {
      key: 'ambulances',
      prompt: 'How many ambulances do you have ready to dispatch?',
      title: 'Ambulance count',
      numeric: true,
      choices: [
        { label: '2 ambulances', value: 2, mark: '2', detail: 'Small standby fleet' },
        { label: '5 ambulances', value: 5, mark: '5', detail: 'Medium hospital fleet' },
        { label: '10 ambulances', value: 10, mark: '10', detail: 'Large emergency fleet' },
        { label: 'Other (type exact count)', custom: true, mark: '#', detail: 'Enter exact number' },
      ],
    },
    {
      key: 'beds',
      prompt: 'How many emergency hospital beds are currently available?',
      title: 'Available beds',
      numeric: true,
      choices: [
        { label: '20 beds', value: 20, mark: '20', detail: 'Initial emergency capacity' },
        { label: '40 beds', value: 40, mark: '40', detail: 'Medium ward capacity' },
        { label: '60 beds', value: 60, mark: '60', detail: 'Large emergency capacity' },
        { label: 'Other (type exact count)', custom: true, mark: '#', detail: 'Enter exact number' },
      ],
    },
    {
      key: 'doctors',
      prompt: 'How many doctors are currently on duty?',
      title: 'Available doctors',
      numeric: true,
      choices: [
        { label: '5 doctors', value: 5, mark: '5', detail: 'On-call unit' },
        { label: '15 doctors', value: 15, mark: '15', detail: 'Multi-specialty team' },
        { label: '30 doctors', value: 30, mark: '30', detail: 'Full hospital shift' },
        { label: 'Other (type exact count)', custom: true, mark: '#', detail: 'Enter exact number' },
      ],
    },
    locStep,
    availStep,
  ];
}

function askNextTeamGuidedStep() {
  if (!teamGuidedState.queue.length) {
    finishTeamGuidedSetup();
    return;
  }
  const q = teamGuidedState.queue.shift();
  teamGuidedState.current = q;
  appendTeamMessage('assistant', q.prompt);
  if ($('#teamGuidedLocationRow')) $('#teamGuidedLocationRow').hidden = !q.isLocation;
  const inputEl = $('#teamGuidedInput');
  if (inputEl) {
    inputEl.value = '';
    inputEl.placeholder = q.isLocation ? 'Type a Wayanad landmark or tap Use GPS…' : 'Choose above or type your answer…';
  }
  if (q.choices) {
    renderGlassPicker(
      $('#teamPicker'),
      $('#teamPickerTitle'),
      $('#teamPickerOptions'),
      q.title,
      q.choices,
      (choice) => {
        if (choice.custom) {
          if ($('#teamPicker')) $('#teamPicker').hidden = true;
          appendTeamMessage('assistant', q.isLocation ? 'Type your landmark below or tap Use my location.' : 'Type the exact number or value below.');
          inputEl?.focus();
          return;
        }
        handleTeamGuidedAnswer(choice.value !== undefined ? choice.value : choice.label, choice.label);
      },
    );
  } else if ($('#teamPicker')) {
    $('#teamPicker').hidden = true;
  }
}

function handleTeamGuidedAnswer(rawVal, displayLabel = null) {
  const q = teamGuidedState.current;
  if (!q || !teamGuidedState.active) return;
  if (q.boolean) {
    const val = typeof rawVal === 'boolean'
      ? rawVal
      : !/^(no|false|off|pause|paused|busy|unavailable)/i.test(String(rawVal).trim());
    teamGuidedState.data[q.key] = val;
    appendTeamMessage('user', displayLabel || (val ? 'Available' : 'Paused / unavailable'));
  } else if (q.numeric) {
    const m = String(rawVal).match(/\d+/);
    const num = m ? Number(m[0]) : NaN;
    if (!Number.isFinite(num) || num < 0 || (q.key !== 'ambulances' && q.key !== 'doctors' && num < 1)) {
      toast('Please enter a valid number.');
      return;
    }
    teamGuidedState.data[q.key] = num;
    appendTeamMessage('user', displayLabel || String(num));
  } else if (q.key === 'equipment') {
    const arr = Array.isArray(rawVal)
      ? rawVal
      : String(rawVal).split(',').map((s) => s.trim()).filter(Boolean);
    teamGuidedState.data.equipment = arr.length ? arr : ['Other'];
    appendTeamMessage('user', displayLabel || teamGuidedState.data.equipment.join(', '));
  } else {
    const txt = String(rawVal).trim();
    if (txt.length < 2) {
      toast('Enter a valid location name.');
      return;
    }
    teamGuidedState.data[q.key] = txt;
    appendTeamMessage('user', displayLabel || txt);
  }
  if ($('#teamPicker')) $('#teamPicker').hidden = true;
  askNextTeamGuidedStep();
}

async function finishTeamGuidedSetup() {
  teamGuidedState.active = false;
  if ($('#teamPicker')) $('#teamPicker').hidden = true;
  if ($('#teamGuidedLocationRow')) $('#teamGuidedLocationRow').hidden = true;
  appendTeamMessage('assistant', 'Saving your profile and checking nearby waiting requests…');
  await withButtonLoading($('#teamGuidedSend'), async () => {
    try {
    const loc = teamGuidedState.data.location_label || 'Kalpetta, Wayanad';
    let lat = teamGuidedState.lat;
    let lon = teamGuidedState.lon;
    if (!lat && !lon) {
      const geo = await api('/api/geocode', { method: 'POST', body: JSON.stringify({ location_label: loc }) });
      lat = geo.latitude;
      lon = geo.longitude;
    }
    const body = {
      location_label: loc,
      latitude: lat,
      longitude: lon,
      available: teamGuidedState.data.available !== undefined ? Boolean(teamGuidedState.data.available) : true,
      food_people: Number(teamGuidedState.data.food_people || 0),
      rescue_teams: Number(teamGuidedState.data.rescue_teams || 0),
      equipment: teamGuidedState.data.equipment || [],
      ambulances: Number(teamGuidedState.data.ambulances || 0),
      beds: Number(teamGuidedState.data.beds || 0),
      doctors: Number(teamGuidedState.data.doctors || 0),
    };
    const saved = await api('/api/team/profile', { method: 'PUT', body: JSON.stringify(body) });
    toast(saved.retriedRequests ? `Profile saved! Matched ${saved.retriedRequests} waiting request(s).` : 'Team profile saved.');
    if ($('#teamGuidedChat')) $('#teamGuidedChat').hidden = true;
    $('#teamBoard').hidden = false;
    updateWorkspaceModeTabs('work');
    await loadAssignments();
  } catch (err) {
    appendTeamMessage('assistant', `Could not save yet: ${err.message}. Switching to the form so you can adjust it.`);
    showTeamSetup();
  }
  }, 'Saving profile…');
}

function formatSavedTeamSummary(role, prof) {
  if (!prof) return '';
  const statusTxt = prof.available ? 'Available' : 'Paused';
  if (role === 'food') return `Current saved setup: ${prof.location_label} · ${prof.food_people} people food capacity · ${statusTxt}.`;
  if (role === 'rescue') return `Current saved setup: ${prof.location_label} · ${prof.rescue_teams} squads · ${(prof.equipment || []).join(', ') || 'general gear'} · ${statusTxt}.`;
  return `Current saved setup: ${prof.location_label} · ${prof.ambulances} ambulances, ${prof.beds} beds, ${prof.doctors} doctors · ${statusTxt}.`;
}

function startGuidedTeamSetup(role, existingProfile = null) {
  if (!$('#teamGuidedChat')) { showTeamSetup(); return; }
  updateWorkspaceModeTabs('chat');
  if ($('#teamWelcome')) $('#teamWelcome').hidden = true;
  $('#teamSetup').hidden = true;
  $('#teamBoard').hidden = true;
  $('#teamGuidedChat').hidden = false;
  if ($('#teamGuidedMessages')) $('#teamGuidedMessages').replaceChildren();
  if (existingProfile) {
    appendTeamMessage('assistant', formatSavedTeamSummary(role, existingProfile));
  }
  teamGuidedState.queue = teamGuidedQueueFor(role);
  teamGuidedState.current = null;
  teamGuidedState.data = {};
  teamGuidedState.lat = 0;
  teamGuidedState.lon = 0;
  teamGuidedState.active = true;
  askNextTeamGuidedStep();
}

// --- Guided Chat for Local Officer (`officer.html`) ---
function officerGuidedQueue() {
  return [
    {
      key: 'location_label',
      prompt: 'Which place, road, or Wayanad landmark is this report for?',
      title: 'Place or Wayanad landmark',
      isLocation: true,
      choices: [
        { label: 'Kalpetta', value: 'Kalpetta, Wayanad', mark: 'K', detail: 'District headquarters' },
        { label: 'Meppadi bridge', value: 'meppadi bridge', mark: 'M', detail: 'Meppadi / Chooralmala corridor' },
        { label: 'Chooralmala', value: 'Chooralmala, Wayanad', mark: 'C', detail: 'Upper landslide zone' },
        { label: 'Sulthan Bathery', value: 'Sulthan Bathery, Wayanad', mark: 'SB', detail: 'East Wayanad route' },
        { label: 'Vythiri', value: 'Vythiri, Wayanad', mark: 'V', detail: 'NH 766 pass corridor' },
        { label: 'Other place (type landmark)', custom: true, mark: '+', detail: 'Type place or tap Use my location' },
      ],
    },
    {
      key: 'kind',
      prompt: 'What happened at this location?',
      title: 'What happened?',
      choices: [
        { label: 'Rockfall blocking road', value: 'Rockfall blocking the road', mark: '▲', detail: 'Rocks or boulders on route' },
        { label: 'Flood blocking road', value: 'Flooding blocking the road', mark: '~', detail: 'Waterlogging or flooded bridge' },
        { label: 'Landslide / debris flow', value: 'Landslide blocking the route', mark: '⛰', detail: 'Mudslide or debris blocking access' },
        { label: 'Road blocked / other problem', value: 'Road blocked due to local hazard', mark: '!', detail: 'Trees, downed lines, or road damage' },
        { label: 'Area / road is now cleared', value: 'Hazard and road cleared', mark: '✓', detail: 'Clear matching active hazards on map', isClearance: true },
        { label: 'Other problem (type below)', custom: true, mark: '+', detail: 'Describe what happened in your words' },
      ],
    },
    {
      key: 'severity',
      prompt: 'What is the intensity of this area? (Sets heatmap color: green, yellow, orange, or red)',
      title: 'Area hazard intensity (heat map)',
      isSeverity: true,
      choices: [
        { label: 'Low · Green', value: 'low', mark: '🟢', detail: 'Minor hazard · green heat on map' },
        { label: 'Medium · Yellow', value: 'medium', mark: '🟡', detail: 'Moderate / one lane blocked · yellow heat on map' },
        { label: 'High · Orange', value: 'high', mark: '🟠', detail: 'Major blockage · orange-red heat on map' },
        { label: 'Critical · Red', value: 'critical', mark: '🔴', detail: 'Severe / life-threatening · bright red heat on map' },
      ],
    },
  ];
}

function normalizeOfficerSeverityInput(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (/^(low|green|minor|1)/.test(s) || s.includes('green')) return 'low';
  if (/^(medium|moderate|yellow|2)/.test(s) || s.includes('yellow')) return 'medium';
  if (/^(high|major|orange|3)/.test(s) || s.includes('orange')) return 'high';
  if (/^(critical|severe|red|4)/.test(s) || s.includes('red')) return 'critical';
  return null;
}

function appendOfficerMessage(kind, text) {
  appendGuidedMessage($('#officerGuidedMessages'), kind, text);
}

function askNextOfficerGuidedStep() {
  if (!officerGuidedState.queue.length) {
    finishOfficerGuidedReport();
    return;
  }
  const q = officerGuidedState.queue.shift();
  if (q.isSeverity && officerGuidedState.data.isClearance) {
    finishOfficerGuidedReport();
    return;
  }
  officerGuidedState.current = q;
  appendOfficerMessage('assistant', q.prompt);
  if ($('#officerGuidedLocationRow')) $('#officerGuidedLocationRow').hidden = !q.isLocation;
  const inputEl = $('#officerGuidedInput');
  if (inputEl) {
    inputEl.value = '';
    inputEl.placeholder = q.isLocation
      ? 'Type a Wayanad landmark or tap Use my location…'
      : q.isSeverity
        ? 'Pick Low (green), Medium (yellow), High (orange), or Critical (red)…'
        : 'Choose above or describe what happened…';
  }
  if (q.choices) {
    renderGlassPicker(
      $('#officerPicker'),
      $('#officerPickerTitle'),
      $('#officerPickerOptions'),
      q.title,
      q.choices,
      (choice) => {
        if (choice.custom) {
          if ($('#officerPicker')) $('#officerPicker').hidden = true;
          appendOfficerMessage('assistant', q.isLocation ? 'Type the place/landmark below or tap Use my location.' : 'Type what happened below.');
          inputEl?.focus();
          return;
        }
        handleOfficerGuidedAnswer(choice.value ?? choice.label, choice.label, Boolean(choice.isClearance));
      },
    );
  } else if ($('#officerPicker')) {
    $('#officerPicker').hidden = true;
  }
}

function handleOfficerGuidedAnswer(rawVal, displayLabel = null, isClearance = false) {
  const q = officerGuidedState.current;
  if (!q || !officerGuidedState.active) return;
  const txt = String(rawVal || '').trim();
  if (q.isSeverity) {
    const sev = normalizeOfficerSeverityInput(txt);
    if (!sev) {
      toast('Choose Low (green), Medium (yellow), High (orange), or Critical (red).');
      return;
    }
    officerGuidedState.data.severity = sev;
    appendOfficerMessage('user', displayLabel || sev);
  } else {
    if (txt.length < 2) {
      toast('Enter a bit more detail.');
      return;
    }
    officerGuidedState.data[q.key] = txt;
    if (q.key === 'kind' && (isClearance || /\b(cleared|road clear|reopened|hazard cleared)\b/i.test(txt))) {
      officerGuidedState.data.isClearance = true;
    }
    appendOfficerMessage('user', displayLabel || txt);
  }
  if ($('#officerPicker')) $('#officerPicker').hidden = true;
  askNextOfficerGuidedStep();
}

async function finishOfficerGuidedReport() {
  officerGuidedState.active = false;
  if ($('#officerPicker')) $('#officerPicker').hidden = true;
  if ($('#officerGuidedLocationRow')) $('#officerGuidedLocationRow').hidden = true;
  const loc = officerGuidedState.data.location_label || 'Wayanad';
  const kindTxt = officerGuidedState.data.kind || 'Field observation';
  const sev = officerGuidedState.data.severity || 'medium';
  const message = `${kindTxt} at ${loc}`;
  appendOfficerMessage('assistant', 'Adding to the Report map and heat layer…');
  await withButtonLoading($('#officerGuidedSend'), async () => {
    try {
      const body = { message, location_label: loc };
      if (!officerGuidedState.data.isClearance) body.severity = sev;
      if (officerGuidedState.lat && officerGuidedState.lon) {
        body.latitude = officerGuidedState.lat;
        body.longitude = officerGuidedState.lon;
      }
      const res = await api('/api/officer/reports', { method: 'POST', body: JSON.stringify(body) });
      const rep = res.report || res;
      await loadOfficerReports();
      const reply = rep.isClearance
        ? `✓ Cleared ${rep.clearedCount || 0} active hazard(s) near ${rep.locationLabel || loc}. Showing Report map.`
        : `✓ Pinned ${formatHazardType(rep.hazardType)} (${rep.severity || sev}) near ${rep.locationLabel || loc} on the Report map & heatmap.`;
      appendOfficerMessage('assistant', reply);
      toast(rep.isClearance ? 'Hazard cleared on map.' : `Added ${rep.severity || sev} hazard pin & heatmap.`);
      await switchWorkspaceMode('work');
      if (officerMap && rep.latitude && rep.longitude) {
        setTimeout(() => officerMap?.setView([Number(rep.latitude), Number(rep.longitude)], 13), 80);
      }
    } catch (err) {
      appendOfficerMessage('assistant', `Could not submit update: ${err.message}`);
      toast(err.message);
    }
  }, 'Submitting report…');
}

function startGuidedOfficerChat() {
  if (!$('#officerGuidedChat')) return;
  if ($('#officerGuidedMessages')) $('#officerGuidedMessages').replaceChildren();
  officerGuidedState.queue = officerGuidedQueue();
  officerGuidedState.current = null;
  officerGuidedState.data = {};
  officerGuidedState.lat = 0;
  officerGuidedState.lon = 0;
  officerGuidedState.active = true;
  askNextOfficerGuidedStep();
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
  const assignments = (assignmentData.assignments || []).filter((item) => item.assignment_status === 'offered' || item.assignment_status === 'accepted');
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
  $('#teamLocationButton').addEventListener('click', () => withButtonLoading($('#teamLocationButton'), async () => {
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
  }, 'Getting location…'));
}

if ($('#tabModeChat')) {
  $('#tabModeChat').addEventListener('click', () => { switchWorkspaceMode('chat').catch((err) => toast(err.message)); });
}
if ($('#tabModeWork')) {
  $('#tabModeWork').addEventListener('click', () => { switchWorkspaceMode('work').catch((err) => toast(err.message)); });
}
if ($('#workspaceModeSwitch')) {
  $('#workspaceModeSwitch').addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextMode = event.target.dataset.mode === 'chat' ? 'work' : 'chat';
    switchWorkspaceMode(nextMode).catch((err) => toast(err.message));
    (nextMode === 'chat' ? $('#tabModeChat') : $('#tabModeWork'))?.focus();
  });
}
if ($('#officerSwitchToWorkBtn')) {
  $('#officerSwitchToWorkBtn').addEventListener('click', () => { switchWorkspaceMode('work').catch(() => {}); });
}
if ($('#officerGuidedGpsBtn')) {
  $('#officerGuidedGpsBtn').addEventListener('click', () => withButtonLoading($('#officerGuidedGpsBtn'), async () => {
    try {
      const coords = await locate();
      officerGuidedState.lat = coords.latitude;
      officerGuidedState.lon = coords.longitude;
      handleOfficerGuidedAnswer(placeLabel(coords), `GPS (${coords.latitude.toFixed(4)}, ${coords.longitude.toFixed(4)})`);
    } catch (error) {
      toast(error.message);
    }
  }, 'Getting location…'));
}
if ($('#officerGuidedForm')) {
  $('#officerGuidedForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const val = ($('#officerGuidedInput')?.value || '').trim();
    if (!val) return;
    $('#officerGuidedInput').value = '';
    handleOfficerGuidedAnswer(val);
  });
}
if ($('#officerGuidedInput')) {
  $('#officerGuidedInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('#officerGuidedForm')?.requestSubmit();
    }
  });
}
if ($('#teamStartButton')) {
  $('#teamStartButton').addEventListener('click', () => startGuidedTeamSetup(user?.role || defaultRole));
}
if ($('#teamUseFormButton')) {
  $('#teamUseFormButton').addEventListener('click', () => showTeamSetup());
}
if ($('#teamSwitchToFormBtn')) {
  $('#teamSwitchToFormBtn').addEventListener('click', () => {
    updateWorkspaceModeTabs('work');
    api('/api/team/profile').then((res) => showTeamSetup(res.profile || null)).catch(() => showTeamSetup());
  });
}
if ($('#teamGuidedGpsBtn')) {
  $('#teamGuidedGpsBtn').addEventListener('click', () => withButtonLoading($('#teamGuidedGpsBtn'), async () => {
    try {
      const coords = await locate();
      teamGuidedState.lat = coords.latitude;
      teamGuidedState.lon = coords.longitude;
      handleTeamGuidedAnswer(placeLabel(coords), `GPS (${coords.latitude.toFixed(4)}, ${coords.longitude.toFixed(4)})`);
    } catch (error) {
      toast(error.message);
    }
  }, 'Getting location…'));
}
if ($('#teamGuidedForm')) {
  $('#teamGuidedForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const val = ($('#teamGuidedInput')?.value || '').trim();
    if (!val) return;
    $('#teamGuidedInput').value = '';
    handleTeamGuidedAnswer(val);
  });
}
if ($('#teamGuidedInput')) {
  $('#teamGuidedInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('#teamGuidedForm')?.requestSubmit();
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
    const submitBtn = form.querySelector('button[type="submit"]');
    await withButtonLoading(submitBtn, async () => {
      const f = new FormData(form);
      const locLabel = String(f.get('location_label') || '').trim();
      let lat = Number(form.elements.latitude.value);
      let lon = Number(form.elements.longitude.value);
      if (!form.elements.latitude.value || !form.elements.longitude.value) {
        if (locLabel.length >= 2) {
          try {
            const geo = await api('/api/geocode', { method: 'POST', body: JSON.stringify({ location_label: locLabel }) });
            lat = geo.latitude;
            lon = geo.longitude;
            form.elements.latitude.value = lat;
            form.elements.longitude.value = lon;
          } catch (_) {}
        }
      }
      if (!form.elements.latitude.value || !form.elements.longitude.value) {
        toast('Use your location or enter a Wayanad landmark.');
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
        updateWorkspaceModeTabs('work');
        await loadAssignments();
      } catch (error) {
        toast(error.message);
      }
    }, 'Saving profile…');
  });
}

if ($('#editProfile')) {
  $('#editProfile').addEventListener('click', () => withButtonLoading($('#editProfile'), async () => {
    const { profile } = await api('/api/team/profile');
    showTeamSetup(profile);
  }, 'Loading profile…'));
}

if ($('#assignments')) {
  $('#assignments').addEventListener('click', async (event) => {
    const action = event.target.closest('[data-action]');
    const complete = event.target.closest('[data-complete]');
    const completeCleared = event.target.closest('[data-complete-cleared]');
    const activeBtn = action || complete || completeCleared;
    if (!activeBtn) return;
    await withButtonLoading(activeBtn, async () => {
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
          toast('Task completed.');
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
    }, 'Updating task…');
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
const peopleGuidedState = { active: false, step: 0, help: null, location: null };

function hidePeoplePicker() {
  if ($('#picker')) $('#picker').hidden = true;
  peopleGuidedState.active = false;
}

function submitPeopleGuidedChoice(textMessage, locationOverride = null) {
  const msgInput = $('#requestMessage');
  const locInput = $('#requestLocation');
  if (locationOverride && locInput) {
    locInput.value = locationOverride;
    $('#requestLat').value = '';
    $('#requestLon').value = '';
  }
  if (msgInput) msgInput.value = textMessage;
  hidePeoplePicker();
  $('#requestForm')?.requestSubmit();
}

function showClarifyPicker(req) {
  const picker = $('#picker');
  if (!picker || !req) return;
  const isNeedHuman = req.status === 'needs_human';
  if (isNeedHuman) {
    renderGlassPicker(
      picker,
      $('#pickerTitle'),
      $('#pickerOptions'),
      'Clarify help type',
      [
        { label: 'Food supply', mark: 'F', detail: 'Food, water, or rations' },
        { label: 'Rescue support', mark: 'R', detail: 'Evacuation or trapped rescue' },
        { label: 'Hospital / Medical', mark: 'H', detail: 'Ambulance, beds, or doctors' },
        { label: 'Type custom details', custom: true, mark: '+', detail: 'Describe in the chat bar below' },
      ],
      (choice) => {
        if (choice.custom) { hidePeoplePicker(); $('#requestMessage')?.focus(); return; }
        submitPeopleGuidedChoice(choice.label);
      },
    );
  } else {
    renderGlassPicker(
      picker,
      $('#pickerTitle'),
      $('#pickerOptions'),
      'How many people need help?',
      [
        { label: '5 people', mark: '5', detail: 'Small family / group' },
        { label: '15 people', mark: '15', detail: 'Medium group' },
        { label: '30 people', mark: '30', detail: 'Large group' },
        { label: '50 people', mark: '50', detail: 'Camp / community batch' },
        { label: 'Other (type exact number)', custom: true, mark: '#', detail: 'Enter exact count below' },
      ],
      (choice) => {
        if (choice.custom) { hidePeoplePicker(); $('#requestMessage')?.focus(); return; }
        submitPeopleGuidedChoice(choice.label);
      },
    );
  }
}

function startPeopleGuidedStep(step) {
  const picker = $('#picker');
  if (!picker) return;
  peopleGuidedState.active = true;
  peopleGuidedState.step = step;

  if (step === 1) {
    renderGlassPicker(
      picker,
      $('#pickerTitle'),
      $('#pickerOptions'),
      'Choose support',
      [
        { label: 'Rescue', mark: 'R', detail: 'Flood, landslide, or stranded rescue' },
        { label: 'Hospital', mark: 'H', detail: 'Medical emergency, beds, or ambulance' },
        { label: 'Food supply', mark: 'F', detail: 'Meals, rations, and drinking water' },
        { label: 'Other (type freely)', custom: true, mark: '+', detail: 'Write your own message below' },
      ],
      (choice) => {
        if (choice.custom) { hidePeoplePicker(); $('#requestMessage')?.focus(); return; }
        peopleGuidedState.help = choice.label;
        startPeopleGuidedStep(2);
      },
    );
  } else if (step === 2) {
    renderGlassPicker(
      picker,
      $('#pickerTitle'),
      $('#pickerOptions'),
      'Choose area in Wayanad',
      [
        { label: 'Meppadi bridge', mark: 'M', detail: 'Meppadi / Chooralmala corridor' },
        { label: 'Chooralmala', mark: 'C', detail: 'Chooralmala / Mundakkai' },
        { label: 'Kalpetta', mark: 'K', detail: 'Kalpetta town area' },
        { label: 'Sulthan Bathery', mark: 'SB', detail: 'East Wayanad' },
        { label: 'Other location (type below)', custom: true, mark: '+', detail: 'Type landmark or tap GPS' },
      ],
      (choice) => {
        if (choice.custom) {
          hidePeoplePicker();
          $('#requestLocation')?.focus();
          toast('Type your landmark or tap Use my location.');
          return;
        }
        peopleGuidedState.location = choice.label;
        if ($('#requestLocation')) $('#requestLocation').value = choice.label;
        startPeopleGuidedStep(3);
      },
    );
  } else if (step === 3) {
    const helpType = peopleGuidedState.help || 'Support';
    renderGlassPicker(
      picker,
      $('#pickerTitle'),
      $('#pickerOptions'),
      `People needing ${helpType.toLowerCase()}`,
      [
        { label: '5 people', count: 5, mark: '5', detail: 'Small group / family' },
        { label: '15 people', count: 15, mark: '15', detail: 'Medium group' },
        { label: '30 people', count: 30, mark: '30', detail: 'Large group' },
        { label: '50 people', count: 50, mark: '50', detail: 'Community shelter / camp' },
        { label: 'Other (type exact count)', custom: true, mark: '#', detail: 'Enter exact number below' },
      ],
      (choice) => {
        if (choice.custom) {
          hidePeoplePicker();
          if ($('#requestMessage')) {
            $('#requestMessage').value = `${helpType} needed for `;
            $('#requestMessage').focus();
          }
          return;
        }
        const loc = peopleGuidedState.location || $('#requestLocation')?.value.trim() || 'Wayanad';
        submitPeopleGuidedChoice(`${helpType} needed for ${choice.count} people`, loc);
      },
    );
  }
}

function setClarifyContext(req) {
  pendingClarifyRequest = req && (req.status === 'needs_count' || req.status === 'needs_human') ? req : null;
  const textarea = $('#requestMessage');
  const locInput = $('#requestLocation');
  const cancelBtn = $('#cancelClarifyButton');
  if (cancelBtn) cancelBtn.hidden = !pendingClarifyRequest;
  if (!textarea) return;
  if (pendingClarifyRequest) {
    textarea.placeholder = pendingClarifyRequest.clarification_question || 'Reply to clarify your request (e.g., "rescue for 12 people")…';
    if (locInput && !locInput.value.trim() && pendingClarifyRequest.location_label) {
      locInput.value = pendingClarifyRequest.location_label;
    }
    showClarifyPicker(pendingClarifyRequest);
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
    if (!pendingClarifyRequest && !peopleGuidedState.active) hidePeoplePicker();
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
    addAssistant('Tell us what support is needed, or choose an option below. We’ll identify the request type and dispatch the closest available team.');
    startPeopleGuidedStep(1);
  }
}

function renderPeopleUnauthenticated() {
  if ($('#accessDenied')) $('#accessDenied').hidden = true;
  if ($('#workspace')) $('#workspace').hidden = false;
  switchPeopleMode('chat');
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
    addAssistant('Tell us what support is needed, or choose an option below. You can send right away as a guest, or sign in to view your saved request history.');
  }
  startPeopleGuidedStep(1);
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
  $('#requestLocationButton').addEventListener('click', () => withButtonLoading($('#requestLocationButton'), async () => {
    const button = $('#requestLocationButton');
    try {
      const coords = await locate();
      $('#requestLat').value = coords.latitude;
      $('#requestLon').value = coords.longitude;
      $('#requestLocation').value = placeLabel(coords);
      $('#requestLocationStatus').textContent = 'Location added';
      button.classList.add('located');
    } catch (error) {
      toast(error.message);
    }
  }, 'Getting location…'));
}
if ($('#requestLocation')) {
  $('#requestLocation').addEventListener('input', () => {
    $('#requestLat').value = '';
    $('#requestLon').value = '';
    $('#requestLocationStatus').textContent = 'Use location access to dispatch nearby';
  });
}
if ($('#pickerDismiss')) {
  $('#pickerDismiss').addEventListener('click', hidePeoplePicker);
}
if ($('#startGuidedPeopleBtn')) {
  $('#startGuidedPeopleBtn').addEventListener('click', () => {
    setClarifyContext(null);
    startPeopleGuidedStep(1);
  });
}
if ($('#cancelClarifyButton')) {
  $('#cancelClarifyButton').addEventListener('click', () => {
    setClarifyContext(null);
    hidePeoplePicker();
    toast('Clarification skipped — type or pick a new help request.');
  });
}
if ($('#copyPeopleChatBtn')) {
  $('#copyPeopleChatBtn').addEventListener('click', async () => {
    const bubbles = [...document.querySelectorAll('#messages .message')].map((row) => {
      const who = row.classList.contains('user') ? 'You' : 'Community Support';
      return `${who}: ${row.querySelector('.bubble')?.textContent || ''}`;
    }).join('\n\n');
    if (!bubbles) { toast('Nothing to copy yet.'); return; }
    try {
      await navigator.clipboard.writeText(bubbles);
      toast('Conversation copied.');
    } catch (_) {
      toast('Clipboard access is unavailable here.');
    }
  });
}
if ($('#requestMessage')) {
  const msgArea = $('#requestMessage');
  msgArea.addEventListener('input', () => {
    msgArea.style.height = 'auto';
    msgArea.style.height = `${Math.min(msgArea.scrollHeight, 130)}px`;
  });
  msgArea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (msgArea.value.trim()) $('#requestForm')?.requestSubmit();
    }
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
    await withButtonLoading(sendBtn, async () => {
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
      }
    }, 'Sending request…');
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
        setButtonLoading(micBtn, true, 'Transcribing voice…');

        stream.getTracks().forEach((track) => track.stop());

        const actualMime = (mediaRecorder.mimeType || chosenType || 'audio/webm').split(';')[0];
        const blob = new Blob(audioChunks, { type: actualMime });
        const reader = new FileReader();

        const resetMic = () => {
          micBtn.classList.remove('processing');
          setButtonLoading(micBtn, false);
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

// --- People Chat | Call Mode Switcher & Voice Call Bot ---
let stopPeopleCallIfActive = null;

function updatePeopleModeTabs(mode) {
  const isCall = mode === 'call';
  if ($('#tabPeopleChat')) {
    $('#tabPeopleChat').classList.toggle('is-active', !isCall);
    $('#tabPeopleChat').setAttribute('aria-selected', String(!isCall));
  }
  if ($('#tabPeopleCall')) {
    $('#tabPeopleCall').classList.toggle('is-active', isCall);
    $('#tabPeopleCall').setAttribute('aria-selected', String(isCall));
  }
  if ($('#chatLayout')) $('#chatLayout').hidden = isCall;
  if ($('#callOverlay')) $('#callOverlay').hidden = !isCall;
  if ($('#startGuidedPeopleBtn')) $('#startGuidedPeopleBtn').hidden = isCall;
  if ($('#copyPeopleChatBtn')) $('#copyPeopleChatBtn').hidden = isCall;
}

function switchPeopleMode(mode) {
  if (mode !== 'call' && typeof stopPeopleCallIfActive === 'function') {
    stopPeopleCallIfActive();
  }
  updatePeopleModeTabs(mode);
}

if ($('#tabPeopleChat')) {
  $('#tabPeopleChat').addEventListener('click', () => switchPeopleMode('chat'));
}
if ($('#tabPeopleCall')) {
  $('#tabPeopleCall').addEventListener('click', () => switchPeopleMode('call'));
}
if ($('#peopleModeSwitch')) {
  $('#peopleModeSwitch').addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const nextMode = event.target.dataset.mode === 'chat' ? 'call' : 'chat';
    switchPeopleMode(nextMode);
    (nextMode === 'chat' ? $('#tabPeopleChat') : $('#tabPeopleCall'))?.focus();
  });
}

if ($('#callOverlay')) {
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

  const waveCard = $('#callWaveCard');
  const waveCanvas = $('#callWaveCanvas');
  const recLabelEl = $('#callRecLabel');
  const recTimerEl = $('#callRecordTimer');
  const WAVE_POINT_COUNT = 36;
  let waveRafId = null;
  let recordTimerInterval = null;
  let smoothedPoints = new Array(WAVE_POINT_COUNT).fill(0);
  let smoothedVoiceRatio = 0;

  function formatDuration(totalSeconds) {
    const safe = Math.max(0, Math.floor(totalSeconds || 0));
    const m = String(Math.floor(safe / 60)).padStart(2, '0');
    const s = String(safe % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  function drawVoiceLine(points, voiceRatio, isListening) {
    if (!waveCanvas) return;
    const ctx = waveCanvas.getContext('2d');
    if (!ctx) return;

    const cssWidth = waveCanvas.clientWidth || 340;
    const cssHeight = waveCanvas.clientHeight || 46;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(cssWidth * dpr);
    const targetH = Math.round(cssHeight * dpr);
    if (waveCanvas.width !== targetW || waveCanvas.height !== targetH) {
      waveCanvas.width = targetW;
      waveCanvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const padX = 4;
    const drawW = Math.max(20, cssWidth - padX * 2);
    const baseY = cssHeight - 8;
    const maxLift = Math.max(10, baseY - 6);

    // Always anchor with a simple lower baseline line
    ctx.beginPath();
    ctx.moveTo(padX, baseY);
    ctx.lineTo(cssWidth - padX, baseY);
    ctx.strokeStyle = isListening ? 'rgba(168,200,168,0.42)' : 'rgba(154,176,154,0.34)';
    ctx.lineWidth = 1.5;
    ctx.lineCap = 'round';
    ctx.stroke();

    // When silent / idle, keep the interface as a clean simple flat line
    if (!isListening || voiceRatio <= 0.015) {
      ctx.beginPath();
      ctx.moveTo(padX, baseY);
      ctx.lineTo(cssWidth - padX, baseY);
      ctx.strokeStyle = isListening ? 'rgba(182,216,184,0.7)' : 'rgba(154,176,154,0.52)';
      ctx.lineWidth = 2;
      ctx.stroke();
      return;
    }

    const n = points.length;
    const coords = new Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const envelope = Math.sin(t * Math.PI);
      const amp = Math.max(0, Math.min(1, points[i])) * envelope;
      coords[i] = {
        x: padX + t * drawW,
        y: baseY - amp * maxLift,
      };
    }

    // Soft sage fill beneath the raised voice curve down to the lower baseline
    ctx.beginPath();
    ctx.moveTo(coords[0].x, baseY);
    ctx.lineTo(coords[0].x, coords[0].y);
    for (let i = 0; i < n - 1; i++) {
      const midX = (coords[i].x + coords[i + 1].x) * 0.5;
      const midY = (coords[i].y + coords[i + 1].y) * 0.5;
      ctx.quadraticCurveTo(coords[i].x, coords[i].y, midX, midY);
    }
    ctx.lineTo(coords[n - 1].x, coords[n - 1].y);
    ctx.lineTo(coords[n - 1].x, baseY);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, baseY - maxLift, 0, baseY);
    grad.addColorStop(0, 'rgba(124,224,143,0.32)');
    grad.addColorStop(1, 'rgba(124,224,143,0.02)');
    ctx.fillStyle = grad;
    ctx.fill();

    // Crisp upward voice curve line
    ctx.beginPath();
    ctx.moveTo(coords[0].x, coords[0].y);
    for (let i = 0; i < n - 1; i++) {
      const midX = (coords[i].x + coords[i + 1].x) * 0.5;
      const midY = (coords[i].y + coords[i + 1].y) * 0.5;
      ctx.quadraticCurveTo(coords[i].x, coords[i].y, midX, midY);
    }
    ctx.lineTo(coords[n - 1].x, coords[n - 1].y);
    ctx.strokeStyle = '#9be4a9';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  function setVoiceCardState({ listening = false, hasVoice = false, label = 'Mic ready', elapsedSec = null } = {}) {
    if (waveCard) {
      waveCard.classList.toggle('is-listening', listening);
      waveCard.classList.toggle('has-voice', listening && hasVoice);
      waveCard.disabled = !listening;
      if (listening) {
        waveCard.title = 'Tap to finish speaking';
      } else {
        waveCard.removeAttribute('title');
      }
    }
    if (recLabelEl) recLabelEl.textContent = label;
    if (elapsedSec !== null && recTimerEl) {
      recTimerEl.textContent = formatDuration(elapsedSec);
    }
  }

  function stopWaveMonitor(nextLabel = 'Processing…', resetTimer = false) {
    if (waveRafId !== null) {
      cancelAnimationFrame(waveRafId);
      waveRafId = null;
    }
    if (recordTimerInterval !== null) {
      clearInterval(recordTimerInterval);
      recordTimerInterval = null;
    }
    smoothedPoints.fill(0);
    smoothedVoiceRatio = 0;
    setVoiceCardState({
      listening: false,
      hasVoice: false,
      label: nextLabel,
      elapsedSec: resetTimer ? 0 : null,
    });
    drawVoiceLine(smoothedPoints, 0, false);
  }

  function startWaveMonitor(analyser, recordStart) {
    stopWaveMonitor('Listening — quiet', true);
    setVoiceCardState({ listening: true, hasVoice: false, label: 'Listening — quiet', elapsedSec: 0 });

    recordTimerInterval = setInterval(() => {
      if (recTimerEl) {
        recTimerEl.textContent = formatDuration((Date.now() - recordStart) / 1000);
      }
    }, 200);

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const timeData = analyser ? new Uint8Array(analyser.fftSize) : null;
    const freqData = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;

    const tick = () => {
      if (!callRecorder || callRecorder.state !== 'recording') return;

      let rms = 0;
      if (analyser && timeData && freqData) {
        analyser.getByteTimeDomainData(timeData);
        let sumSq = 0;
        for (let i = 0; i < timeData.length; i++) {
          const v = (timeData[i] - 128) / 128;
          sumSq += v * v;
        }
        rms = Math.sqrt(sumSq / timeData.length);
        analyser.getByteFrequencyData(freqData);
      }

      const voiceActive = rms > 0.014;
      const rmsLevel = voiceActive ? Math.min(1, (rms - 0.012) * 8.5) : 0;
      smoothedVoiceRatio += (rmsLevel - smoothedVoiceRatio) * (voiceActive ? 0.35 : 0.16);

      if (!voiceActive) {
        for (let i = 0; i < WAVE_POINT_COUNT; i++) {
          smoothedPoints[i] *= 0.78;
          if (smoothedPoints[i] < 0.005) smoothedPoints[i] = 0;
        }
      } else if (reducedMotion || !freqData) {
        for (let i = 0; i < WAVE_POINT_COUNT; i++) {
          smoothedPoints[i] += (smoothedVoiceRatio - smoothedPoints[i]) * 0.3;
        }
      } else {
        const minBin = 2;
        const maxBin = Math.min(freqData.length - 1, 74);
        const span = Math.max(1, maxBin - minBin);
        for (let i = 0; i < WAVE_POINT_COUNT; i++) {
          // Mirror-like organic speech contour centered around vocal energy
          const idxRatio = Math.abs((i / (WAVE_POINT_COUNT - 1)) * 2 - 1);
          const bin = Math.min(maxBin, minBin + Math.floor((1 - idxRatio * 0.75) * span));
          const freqNorm = (freqData[bin] || 0) / 255;
          const target = Math.min(1, freqNorm * 0.65 + rmsLevel * 0.55);
          const rate = target > smoothedPoints[i] ? 0.42 : 0.22;
          smoothedPoints[i] += (target - smoothedPoints[i]) * rate;
        }
      }

      const showVoice = voiceActive || smoothedVoiceRatio > 0.05;
      waveCard?.classList.toggle('has-voice', showVoice);
      if (recLabelEl) {
        recLabelEl.textContent = showVoice ? 'Voice detected' : 'Listening — quiet';
      }

      drawVoiceLine(smoothedPoints, smoothedVoiceRatio, true);
      waveRafId = requestAnimationFrame(tick);
    };

    waveRafId = requestAnimationFrame(tick);
  }

  window.addEventListener('resize', () => {
    if (!$('#callOverlay')?.hidden) {
      drawVoiceLine(smoothedPoints, smoothedVoiceRatio, Boolean(callRecorder && callRecorder.state === 'recording'));
    }
  });

  if ($('#tabPeopleCall')) {
    $('#tabPeopleCall').addEventListener('click', () => {
      requestAnimationFrame(() => drawVoiceLine(smoothedPoints, smoothedVoiceRatio, Boolean(callRecorder && callRecorder.state === 'recording')));
    });
  }

  function normalizeCallLang(code) {
    const raw = String(code || '').trim().replace('_', '-');
    if (!raw) return 'en-IN';
    if (raw.includes('-')) {
      const [lang, region] = raw.split('-', 2);
      return `${lang.toLowerCase()}-${region.toUpperCase()}`;
    }
    const shortMap = {
      en: 'en-IN',
      english: 'en-IN',
      ml: 'ml-IN',
      malayalam: 'ml-IN',
      ta: 'ta-IN',
      tamil: 'ta-IN',
      hi: 'hi-IN',
      hindi: 'hi-IN',
      kn: 'kn-IN',
      kannada: 'kn-IN',
      te: 'te-IN',
      telugu: 'te-IN',
      bn: 'bn-IN',
      bengali: 'bn-IN',
      mr: 'mr-IN',
      marathi: 'mr-IN',
      gu: 'gu-IN',
      gujarati: 'gu-IN',
      pa: 'pa-IN',
      punjabi: 'pa-IN',
      ur: 'ur-IN',
      urdu: 'ur-IN',
    };
    return shortMap[raw.toLowerCase()] || raw.toLowerCase();
  }

  function callSetStatus(text) {
    const el = $('#callStatus');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-loading', typeof text === 'string' && text.endsWith('…') && !text.startsWith('Listening'));
  }

  function callUpdateTimer() {
    callSeconds++;
    const el = $('#callTimer');
    if (el) el.textContent = formatDuration(callSeconds);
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
    stopWaveMonitor('Bot speaking', false);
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
    if (callMuted || !callActive) {
      stopWaveMonitor(callMuted ? 'Mic muted' : 'Mic ready', false);
      return { text: '', error: '' };
    }
    callSetStatus('Listening… (speak clearly)');
    const pulseEl = $('#callPulseWrap');
    pulseEl?.classList.add('user-speaking');

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    let recognition = null;
    let browserTranscript = '';

    try {
      callStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const chosenType = candidates.find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
      callRecorder = chosenType ? new MediaRecorder(callStream, { mimeType: chosenType }) : new MediaRecorder(callStream);

      // Start browser SpeechRecognition in parallel as an automatic fallback if server transcription is unconfigured
      if (SpeechRec) {
        try {
          recognition = new SpeechRec();
          recognition.lang = callLang || 'en-IN';
          recognition.interimResults = true;
          recognition.continuous = true;
          recognition.onresult = (evt) => {
            let txt = '';
            for (let i = 0; i < evt.results.length; i++) {
              txt += `${evt.results[i][0]?.transcript || ''} `;
            }
            if (txt.trim()) browserTranscript = txt.trim();
          };
          recognition.onerror = () => {};
          recognition.start();
        } catch (_) {
          recognition = null;
        }
      }

      // Use AudioContext time-domain RMS for reliable silence detection across microphones
      let audioCtx = null;
      let analyser = null;
      let silenceStart = 0;
      let hasSpeech = false;
      let silenceCheckInterval = null;

      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume();
        }
        const source = audioCtx.createMediaStreamSource(callStream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
      } catch (_) {
        audioCtx = null;
        analyser = null;
      }

      const stopRecordingNow = () => {
        if (callRecorder && callRecorder.state === 'recording') {
          try { callRecorder.stop(); } catch (_) {}
        }
      };
      if (pulseEl) {
        pulseEl.title = 'Tap to finish speaking';
        pulseEl.onclick = stopRecordingNow;
      }
      if (waveCard) {
        waveCard.onclick = stopRecordingNow;
      }

      return await new Promise((resolve) => {
        callRecorder.addEventListener('dataavailable', (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        });

        callRecorder.addEventListener('stop', () => {
          pulseEl?.classList.remove('user-speaking');
          if (pulseEl) pulseEl.onclick = null;
          if (waveCard) waveCard.onclick = null;
          if (silenceCheckInterval) clearInterval(silenceCheckInterval);
          stopWaveMonitor('Processing…', false);
          if (recognition) { try { recognition.stop(); } catch (_) {} }
          if (audioCtx) { try { audioCtx.close(); } catch (_) {} }
          callStream?.getTracks().forEach((t) => t.stop());
          callStream = null;

          if (!chunks.length) {
            resolve({ text: browserTranscript, error: '' });
            return;
          }

          callSetStatus('Processing…');
          const mime = (callRecorder.mimeType || chosenType || 'audio/webm').split(';')[0];
          const blob = new Blob(chunks, { type: mime });

          // Tiny blobs (< 300B) contain no audio frame
          if (blob.size < 300) {
            resolve({ text: browserTranscript, error: '' });
            return;
          }

          const reader = new FileReader();
          reader.onloadend = async () => {
            try {
              const b64 = String(reader.result || '').split(',')[1] || '';
              if (!b64 || b64.length < 100) {
                resolve({ text: browserTranscript, error: '' });
                return;
              }
              const result = await api('/api/transcribe', {
                method: 'POST',
                body: JSON.stringify({ audio: b64, mimeType: mime }),
              });
              const text = (result.text || '').trim() || browserTranscript;
              resolve({ text, error: '' });
            } catch (err) {
              console.warn('Call transcription error:', err);
              if (browserTranscript) {
                resolve({ text: browserTranscript, error: '' });
              } else {
                resolve({ text: '', error: err?.message || 'Voice transcription failed.' });
              }
            }
          };
          reader.onerror = () => resolve({ text: browserTranscript, error: '' });
          reader.readAsDataURL(blob);
        });

        // Capture chunks progressively every 400ms
        callRecorder.start(400);
        const recordStart = Date.now();
        startWaveMonitor(analyser, recordStart);

        if (analyser) {
          const timeData = new Uint8Array(analyser.fftSize);
          silenceStart = Date.now();

          silenceCheckInterval = setInterval(() => {
            if (!callRecorder || callRecorder.state !== 'recording') {
              clearInterval(silenceCheckInterval);
              return;
            }
            analyser.getByteTimeDomainData(timeData);
            let sumSq = 0;
            for (let i = 0; i < timeData.length; i++) {
              const v = (timeData[i] - 128) / 128;
              sumSq += v * v;
            }
            const rms = Math.sqrt(sumSq / timeData.length);
            if (rms > 0.015 || browserTranscript.length > 0) {
              hasSpeech = true;
              silenceStart = Date.now();
            }

            const elapsed = Date.now() - recordStart;
            const silenceDuration = Date.now() - silenceStart;

            if ((hasSpeech && silenceDuration > 1800) ||
                (!hasSpeech && elapsed > 7000) ||
                elapsed > 15000) {
              stopRecordingNow();
              clearInterval(silenceCheckInterval);
            }
          }, 150);
        } else {
          setTimeout(stopRecordingNow, 9000);
        }
      });
    } catch (err) {
      console.warn('Call recording error:', err);
      pulseEl?.classList.remove('user-speaking');
      if (pulseEl) pulseEl.onclick = null;
      if (waveCard) waveCard.onclick = null;
      stopWaveMonitor(err?.name === 'NotAllowedError' ? 'Microphone blocked' : 'Mic unavailable', true);
      if (recognition) { try { recognition.stop(); } catch (_) {} }
      const msg = err?.name === 'NotAllowedError'
        ? 'Microphone access was denied. Allow mic permission in your browser and try again.'
        : (err?.message || 'Could not access your microphone.');
      return { text: '', error: msg, fatal: err?.name === 'NotAllowedError' };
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
      const { text: userText, error: recError, fatal } = await callRecordUser();
      if (!callActive) break;

      if (recError && !userText.trim()) {
        callHistory.push({ role: 'bot', text: recError });
        callAddTranscript('bot', recError);
        callSetStatus(fatal ? 'Microphone blocked' : 'Voice service error');
        toast(recError);
        $('#callPulseWrap')?.classList.add('bot-speaking');
        await callSpeak(recError, callLang);
        $('#callPulseWrap')?.classList.remove('bot-speaking');
        if (fatal || recError.includes('GEMINI_API_KEY') || recError.includes('API_KEY')) break;
        continue;
      }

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
        if (result.language) callLang = normalizeCallLang(result.language);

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

    updatePeopleModeTabs('call');
    if ($('#callStartWrap')) $('#callStartWrap').hidden = true;
    if ($('#callLiveControls')) $('#callLiveControls').hidden = false;
    $('#callTimer').textContent = '00:00';
    $('#callTranscript').innerHTML = '';
    $('#callMuteBtn')?.classList.remove('active');
    stopWaveMonitor('Bot speaking', true);
    requestAnimationFrame(() => drawVoiceLine(smoothedPoints, 0, false));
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
    stopWaveMonitor('Mic ready', true);
    if ($('#callLiveControls')) $('#callLiveControls').hidden = true;
    if ($('#callStartWrap')) $('#callStartWrap').hidden = false;
    callSetStatus('Call ended. Tap Start voice call to call again, or switch to Chat.');
  }

  stopPeopleCallIfActive = () => {
    if (callActive) endCall();
  };

  $('#callButton')?.addEventListener('click', () => {
    if (!callActive) startCall();
  });
  $('#callStartBtn')?.addEventListener('click', () => {
    if (!callActive) startCall();
  });

  $('#callEndBtn').addEventListener('click', endCall);

  $('#callMuteBtn')?.addEventListener('click', () => {
    callMuted = !callMuted;
    $('#callMuteBtn').classList.toggle('active', callMuted);
    $('#callMuteBtn').querySelector('span').textContent = callMuted ? 'Unmute' : 'Mute';
    if (!callRecorder || callRecorder.state !== 'recording') {
      setVoiceCardState({ listening: false, hasVoice: false, label: callMuted ? 'Mic muted' : 'Mic ready' });
    }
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
  switchPeopleMode('chat');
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
  if ($('#workspaceEyebrow')) $('#workspaceEyebrow').textContent = roleLabel(user.role).toUpperCase();
  startEvents();
  loadNotifications().catch(() => {});
  if (user.role === 'local_officer') {
    if ($('#workspaceTitle')) $('#workspaceTitle').textContent = 'Local officer field desk';
    updateWorkspaceModeTabs('work');
    if ($('#officerGuidedChat')) $('#officerGuidedChat').hidden = true;
    $('#officerBoard').hidden = false;
    initOfficerMap();
    await loadOfficerReports();
  } else {
    if ($('#workspaceTitle')) $('#workspaceTitle').textContent = 'Your response workspace';
    updateWorkspaceModeTabs('work');
    const { profile } = await api('/api/team/profile');
    if (profile) {
      if ($('#teamWelcome')) $('#teamWelcome').hidden = true;
      if ($('#teamGuidedChat')) $('#teamGuidedChat').hidden = true;
      $('#teamSetup').hidden = true;
      $('#teamBoard').hidden = false;
      updateWorkspaceModeTabs('work');
      await loadAssignments();
    } else {
      showTeamWelcome();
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
    $('#bannerLogoutButton').addEventListener('click', () => withButtonLoading($('#bannerLogoutButton'), () => performLogout(), 'Signing out…'));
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
      await withButtonLoading($('#authSubmit'), async () => {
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
        }
      }, signupMode ? 'Creating account…' : 'Signing in…');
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
