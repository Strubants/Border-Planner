import { dist, polygonArea, centroid, pointInPolygon, bbox, closestOnPolygon, distToPolygon, polygonsOverlap, insideOrOn } from './geometry.js';
import { createLabelLayout, labelFitsZone } from './label-layout.js';
import { loadData, saveData, saveRecovery, loadRecoveries, emptyData, uid } from './store.js';
import { PLANT_TYPES, loadTypeFilter, zoneEntries, zoneVisible, mountTypeFilter } from './plant-types.js';
import { mountGardenMap, orthoTiles } from './garden-map.js';
import * as cloud from './cloud-sync.js';
import { open3D } from './view3d.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const $ = id => document.getElementById(id);
const main = $('main'), dlg = $('dlg');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const m2 = cm => (cm / 100).toFixed(2);

let data;
let saveTimer;
let gardenMapCleanup;
let gardenRequestCleanup;
let cloudUser = null;
let cloudRevision = null;
let cloudStatus = 'Not connected';
let cloudChoice = null;
let cloudConflict = false;
let cloudSaveTimer;
let cloudSaveInProgress = false;
let cloudSaveQueued = false;

function updateCloudStatus(message) {
  cloudStatus = message;
  const status = $('cloud-sync-status');
  if (status) status.textContent = message;
}

function queueCloudSave() {
  if (!cloudUser || cloudConflict || reconciling || cloud.getLinkedAccount()?.userId !== cloudUser.id) return;
  clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(syncLocalData, 900);
}

async function syncLocalData() {
  if (!cloudUser || cloudConflict || reconciling || cloud.getLinkedAccount()?.userId !== cloudUser.id) return;
  if (cloudSaveInProgress) {
    cloudSaveQueued = true;
    return;
  }
  cloudSaveInProgress = true;
  try {
    const token = await cloud.getAccessToken();
    const snapshot = JSON.parse(JSON.stringify(data));
    const saved = await cloud.saveUserData(snapshot, cloudRevision, token);
    if (!saved) {
      cloudConflict = true;
      updateCloudStatus('Another device has newer cloud data. Preserving local changes before loading it…');
      return;
    }
    cloudRevision = saved.revision;
    cloud.linkAccount(cloudUser.id, cloudRevision);
    if (canonicalJSON(data) === canonicalJSON(snapshot)) cloud.clearAccountDirty(cloudUser.id);
    else { cloud.markAccountDirty(cloudUser.id); cloudSaveQueued = true; }
    updateCloudStatus(`Synced just now · revision ${cloudRevision}`);
  } catch (error) {
    updateCloudStatus(`Saved on this device. Cloud sync failed: ${error.message}`);
  } finally {
    cloudSaveInProgress = false;
    if (cloudSaveQueued) {
      cloudSaveQueued = false;
      queueCloudSave();
    }
    if (cloudConflict) inspectCloudAccount();
  }
}

let savePending = false;
let dataGeneration = 0;
let currentNav = null;
let currentEditorId = null;
let borderPlantListOpen = false;

function save() {
  dataGeneration++;
  const generation = dataGeneration;
  clearTimeout(saveTimer);
  savePending = true;
  if (cloudUser && cloud.getLinkedAccount()?.userId === cloudUser.id) cloud.markAccountDirty(cloudUser.id);
  saveTimer = setTimeout(async () => {
    try {
      await saveData(data);
      queueCloudSave();
    } catch (error) {
      notify('Saving failed: ' + error.message);
    } finally {
      if (generation === dataGeneration) {
        savePending = false;
        if (cloudConflict && !cloudChoice && ['list', 'plants', 'settings'].includes(currentNav)) inspectCloudAccount();
      }
    }
  }, 200);
}

const byName = (a, b) => a.name.localeCompare(b.name);
const FALLBACK_PLANT = { name: '(deleted plant)', color: '#9aa39a', bloomFrom: 0, bloomTo: 0, water: '', sun: '', notes: '' };
// Combines a planting (zone entry) with its library plant data.
const rp = e => ({ ...(data.plants.find(p => p.id === e.plantId) ?? FALLBACK_PLANT), ...e });
const zonePlantNames = entries => entries.map(e => `${rp(e).name}${e.count ? ' ×' + e.count : ''}`).join(' · ');

// Upgrades data saved before the plant library existed: every distinct plant name becomes a library plant.
function migrate(d) {
  if (!Array.isArray(d.plants)) d.plants = [];
  let changed = false;
  for (const b of d.borders) {
    for (const z of b.zones) {
      z.plants = z.plants.map(e => {
        if (e.plantId) return e;
        changed = true;
        let lib = d.plants.find(p => p.name.toLowerCase() === e.name.toLowerCase());
        if (!lib) {
          lib = { id: uid(), name: e.name, color: e.color || '#e8a2c1', bloomFrom: e.bloomFrom || 0, bloomTo: e.bloomTo || 0, water: e.water || '', sun: e.sun || '', notes: '' };
          d.plants.push(lib);
        }
        return { id: e.id, plantId: lib.id, planted: e.planted || '', note: e.notes || '' };
      });
    }
  }
  if (!Object.hasOwn(d, 'garden')) {
    d.garden = null;
    changed = true;
  }
  if (!Array.isArray(d.gardens)) {
    d.gardens = [];
    changed = true;
  }
  if (d.garden) {
    d.garden.id ??= uid();
    let activeGarden = d.gardens.find(garden => garden.id === d.garden.id);
    if (!activeGarden) {
      activeGarden = d.garden;
      d.gardens.push(activeGarden);
      changed = true;
    }
    d.activeGardenId = activeGarden.id;
    d.garden = activeGarden;
  } else if (d.activeGardenId) {
    d.garden = d.gardens.find(garden => garden.id === d.activeGardenId) || null;
  }
  if (d.version !== 3) changed = true;
  d.version = 3;
  return changed;
}

function canonicalJSON(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJSON(item) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function setHeader(title, { back, actions = [] } = {}) {
  $('title').textContent = title;
  const b = $('back');
  b.hidden = !back;
  b.onclick = back || null;
  $('gear').hidden = !!back;
  const a = $('actions');
  a.innerHTML = '';
  for (const act of actions) {
    const btn = document.createElement('button');
    btn.textContent = act.label;
    btn.onclick = act.onClick;
    a.append(btn);
  }
}

function setNav(active) {
  currentNav = active;
  if (active) { currentEditorId = null; borderPlantListOpen = false; }
  if (cloudUser && cloudConflict && !cloudChoice && !savePending && ['list', 'plants', 'settings'].includes(active)) {
    inspectCloudAccount({ silent: true });
  }
  if (active !== 'garden') {
    gardenRequestCleanup?.();
    gardenRequestCleanup = null;
    gardenMapCleanup?.();
    gardenMapCleanup = null;
  }
  $('nav').classList.toggle('hidden', !active);
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.nav === active));
  $('gear').classList.toggle('on', active === 'settings');
}

document.querySelectorAll('#nav button').forEach(b => {
  b.onclick = () => ({ list: showList, garden: showGarden, plants: () => showPlants(), settings: showSettings })[b.dataset.nav]();
});
$('gear').onclick = () => showSettings();

// ---------- dialogs ----------
// ---------- form widgets (segmented controls, month chips, colour swatches, steppers) ----------
const SWATCHES = ['#d4647a', '#e0794b', '#e3a93b', '#f3ede0', '#9a7bc4', '#6c8fd0', '#8fb06a', '#e8a2c1'];
function enhance(d) {
  d.querySelectorAll('select.seg').forEach(sel => {
    const wrap = document.createElement('div');
    wrap.className = 'seg';
    wrap.setAttribute('role', 'group');
    const opts = [...sel.options].filter(o => o.value !== '' && o.value !== '__new__');
    const draw = () => {
      wrap.classList.toggle('autofilled', sel.classList.contains('autofilled'));
      wrap.querySelectorAll('button').forEach(b => { const on = b.dataset.v === sel.value; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    };
    for (const o of opts) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.v = o.value; b.textContent = o.textContent.replace(/\s*\(.*\)/, '');
      b.onclick = () => { sel.value = sel.value === o.value && sel.dataset.clear !== '0' ? '' : o.value; sel.dispatchEvent(new Event('input', { bubbles: true })); sel.dispatchEvent(new Event('change', { bubbles: true })); };
      wrap.append(b);
    }
    sel.classList.add('seg-src');
    sel.after(wrap);
    sel.addEventListener('change', draw);
    draw();
  });
  for (const [prefix, description] of [['pl', 'blooms'], ['foliage', 'has foliage']]) {
    const months = d.querySelector(`#${prefix}-months`);
    if (!months) continue;
    const from = d.querySelector(`#${prefix}-from`), to = d.querySelector(`#${prefix}-to`);
    let picking = false;
    const draw = () => {
      const f = +from.value, t = +to.value;
      months.querySelectorAll('button').forEach((b, i) => {
        const on = blooms({ bloomFrom: f, bloomTo: t }, i + 1);
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      });
      months.classList.toggle('autofilled', from.classList.contains('autofilled') || to.classList.contains('autofilled'));
      const hint = d.querySelector(`#${prefix}-months-hint`);
      if (hint) hint.textContent = picking ? `Now tap the last month it ${description}.` : f && t ? `${MONTHS[f - 1]} to ${MONTHS[t - 1]}. Tap a month to change it.` : `Tap the first and last month it ${description}.`;
    };
    MONTHS.forEach((m, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = m;
      b.onclick = () => {
        if (!picking) { from.value = to.value = String(i + 1); picking = true; } else { to.value = String(i + 1); picking = false; }
        from.dispatchEvent(new Event('change', { bubbles: true })); to.dispatchEvent(new Event('change', { bubbles: true }));
      };
      months.append(b);
    });
    from.addEventListener('change', draw); to.addEventListener('change', draw);
    d.querySelector(`#${prefix}-months-clear`).onclick = () => {
      picking = false;
      from.value = to.value = '0';
      from.classList.remove('autofilled'); to.classList.remove('autofilled');
      from.dispatchEvent(new Event('change', { bubbles: true }));
      to.dispatchEvent(new Event('change', { bubbles: true }));
    };
    draw();
  }
  const sw = d.querySelector('#pl-swatches'), col = d.querySelector('#pl-color');
  if (sw && col) {
    const draw = () => {
      sw.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.c.toLowerCase() === col.value.toLowerCase()));
      col.classList.toggle('custom', ![...sw.querySelectorAll('button')].some(b => b.dataset.c.toLowerCase() === col.value.toLowerCase()));
    };
    for (const c of SWATCHES) {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.c = c; b.style.background = c; b.setAttribute('aria-label', 'Colour ' + c);
      b.onclick = () => { col.value = c; col.dispatchEvent(new Event('input', { bubbles: true })); };
      sw.append(b);
    }
    col.addEventListener('input', draw); col.addEventListener('change', draw);
    draw();
  }
  d.querySelectorAll('.stepper').forEach(st => {
    const inp = st.querySelector('input');
    const bump = n => { inp.value = Math.max(0, (+inp.value || 0) + n) || ''; inp.dispatchEvent(new Event('input', { bubbles: true })); };
    st.querySelector('.st-minus').onclick = () => bump(-1);
    st.querySelector('.st-plus').onclick = () => bump(1);
  });
}

function openDialog(html, onMount) {
  dlg.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  enhance(dlg);
  onMount?.(dlg);
}
const closeDialog = () => dlg.open && dlg.close();

// In-app replacements for confirm()/alert(), which are blocked or unreliable in some browsers.
function ask(message, okLabel = 'Delete', danger = true) {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.classList.add('confirm');
    d.innerHTML = `<div class="confirm-icon${danger ? ' danger' : ''}">${danger ? ICONS.trash : ICONS.check}</div><p class="confirm-text">${esc(message)}</p>
      <div class="dlg-btns stack"><button class="btn alt" data-r="0">Cancel</button><button class="btn${danger ? ' danger' : ''}" data-r="1">${esc(okLabel)}</button></div>`;
    d.onclose = () => d.remove();
    d.addEventListener('click', e => {
      const r = e.target.dataset?.r;
      if (r === undefined) return;
      resolve(r === '1');
      d.close();
    });
    d.addEventListener('cancel', () => resolve(false));
    document.body.append(d);
    d.showModal();
  });
}

function notify(message) {
  const d = document.createElement('dialog');
  d.innerHTML = `<p style="margin-top:0">${esc(message)}</p><div class="dlg-btns"><button class="btn">OK</button></div>`;
  d.onclose = () => d.remove();
  d.querySelector('button').onclick = () => d.close();
  document.body.append(d);
  d.showModal();
}

// ---------- border list ----------
function borderThumb(b) {
  if (b.points.length < 3) return '<svg viewBox="0 0 80 64" aria-hidden="true"><path d="M14 44 L30 12 L62 18 L68 46 Z" fill="none" stroke="#9aa89a" stroke-width="2" stroke-dasharray="4 4"/></svg>';
  const bb = bbox(b.points), w = Math.max(bb.maxX - bb.minX, 1), h = Math.max(bb.maxY - bb.minY, 1), sc = Math.min(68 / w, 52 / h);
  const pt = q => `${((q.x - bb.minX) * sc + (80 - w * sc) / 2).toFixed(1)},${((q.y - bb.minY) * sc + (64 - h * sc) / 2).toFixed(1)}`;
  const zones = b.zones.filter(z => z.points?.length >= 3).map(z => `<polygon points="${z.points.map(pt).join(' ')}" fill="${esc(z.plants?.[0] ? (data.plants.find(p => p.id === z.plants[0].plantId)?.color || '#8fb06a') : '#8fb06a')}" fill-opacity=".55"/>`).join('');
  return `<svg viewBox="0 0 80 64" aria-hidden="true"><polygon points="${b.points.map(pt).join(' ')}" fill="#dce8d1" stroke="#2f5d3a" stroke-width="2" stroke-linejoin="round"/>${zones}</svg>`;
}

function showList() {
  setNav('list');
  setHeader('Borders');
  main.innerHTML = '<div class="pad page" id="items"></div>';
  const items = $('items');
  if (!data.borders.length) {
    items.innerHTML = `<div class="empty-state">
        <div class="empty-icon">🌱</div>
        <h2>Start with your first border</h2>
        <p class="muted">Draw the outline of a bed on a large canvas. You can add plants after.</p>
        <button class="btn" type="button" id="empty-new">+ New border</button>
      </div>
      <div class="howto"><h3>How it works</h3>
        <div><span>1</span><div><b>Draw an outline</b><small>Trace the shape of your bed</small></div></div>
        <div><span>2</span><div><b>Add planting zones</b><small>Pick plants, quantities and dates</small></div></div>
        <div><span>3</span><div><b>View your garden map</b><small>See your borders in context</small></div></div>
      </div>`;
    $('empty-new').onclick = newBorderDialog;
    return;
  }
  const total = data.borders.reduce((n, b) => n + b.zones.reduce((a, z) => a + z.plants.reduce((s, e) => s + (e.count || 0), 0), 0), 0);
  const head = document.createElement('div');
  head.className = 'page-head';
  head.innerHTML = `<p class="muted">${data.borders.length} border${data.borders.length === 1 ? '' : 's'}${total ? ` · ${total} plants` : ''}</p><button class="btn" type="button" id="list-new">+ New border</button>`;
  items.append(head);
  head.querySelector('#list-new').onclick = newBorderDialog;
  const pill = document.createElement('div');
  pill.className = 'sync-pill';
  pill.innerHTML = `${ICONS.layers}<span>${cloudUser ? 'Cloud sync · Check Account for status' : 'Local data · Sign in to sync'}</span>`;
  items.append(pill);
  const grid = document.createElement('div');
  grid.className = 'card-grid';
  items.append(grid);
  for (const b of data.borders) {
    const plants = b.zones.reduce((n, z) => n + z.plants.reduce((s, e) => s + (e.count || 0), 0), 0);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card click border-card';
    card.innerHTML = `<div class="thumb">${borderThumb(b)}</div><div class="border-info"><b>${esc(b.name)}</b><div class="muted">${b.points.length ? m2(polygonArea(b.points) / 100) + ' m² · ' : ''}${b.zones.length} zone${b.zones.length === 1 ? '' : 's'}${plants ? ` · ${plants} planted` : ''}</div></div><span class="chev" aria-hidden="true">›</span>`;
    card.onclick = () => openEditor(b.id);
    grid.append(card);
  }
}

// ---------- garden parcel lookup ----------
let gardenActions = null;
function showGarden() {
  gardenRequestCleanup?.();
  gardenRequestCleanup = null;
  gardenMapCleanup?.();
  gardenMapCleanup = null;
  setNav('garden');
  setHeader('My Garden');
  main.innerHTML = `<div class="pad garden-page">
    <div class="garden-address-bar">
      <div class="garden-address-search">
        <label for="garden-address">Garden address</label>
        <div class="row garden-search">
          <input type="text" id="garden-address" autocomplete="street-address" placeholder="Street, number, postcode, municipality">
          <button class="btn" id="garden-search" type="button">Search</button>
        </div>
      </div>
      <div class="garden-address-side">
        <div id="garden-status" class="muted" role="status" aria-live="polite"></div>
      </div>
    </div>
    <div id="garden-suggestions"></div>
    <div id="garden-result" class="garden-result"></div>
  </div>`;

  const input = $('garden-address');
  const status = $('garden-status');
  const suggestions = $('garden-suggestions');
  const result = $('garden-result');
  let suggestionTimer;
  let suggestionSequence = 0;
  let suggestionController;
  let lookupSequence = 0;
  let lookupController;

  gardenActions = {
    select(id) {
      const garden = data.gardens.find(item => item.id === id);
      if (!garden) return;
      data.garden = garden;
      data.activeGardenId = garden.id;
      input.value = garden.address;
      clearSuggestions();
      status.textContent = 'Showing the saved parcel.';
      save();
      renderGardenResult(result, garden);
    },
    async remove(id) {
      const garden = data.gardens.find(item => item.id === id);
      if (!garden || !await ask(`Remove ${garden.address} and its garden layout?`, 'Remove address')) return;
      data.gardens = data.gardens.filter(item => item.id !== garden.id);
      if (data.activeGardenId === garden.id) {
        data.garden = data.gardens[0] || null;
        data.activeGardenId = data.garden?.id || null;
      }
      input.value = data.garden?.address || '';
      status.textContent = data.garden ? 'Showing the saved parcel.' : 'Search for an address, then select an individual house-number result.';
      save();
      if (data.garden) renderGardenResult(result, data.garden);
      else result.replaceChildren();
    },
  };
  const apiJson = async (url, controller) => {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`The service returned HTTP ${response.status}.`);
    return response.json();
  };

  const clearSuggestions = () => { suggestions.replaceChildren(); };

  async function findSuggestions() {
    const query = input.value.trim();
    const sequence = ++suggestionSequence;
    suggestionController?.abort();
    clearSuggestions();
    if (query.length < 2) {
      status.textContent = query ? 'Enter at least two characters to search.' : '';
      return;
    }

    const controller = new AbortController();
    suggestionController = controller;
    status.textContent = 'Searching addresses…';
    try {
      const fetchSuggestions = async text => {
        const url = new URL('https://geo.api.vlaanderen.be/Geolocation/v4/Suggestion');
        url.search = new URLSearchParams({ q: text, c: '8' });
        const result = await apiJson(url, controller);
        return Array.isArray(result.SuggestionResult) ? result.SuggestionResult : [];
      };
      // The service returns nothing for "street nr, postcode city"; retry with simpler forms.
      const plain = query.replace(/[,;]+/g, ' ').replace(/\s+/g, ' ').trim();
      const noPostcode = plain.replace(/\b[1-9]\d{3}\b/g, '').replace(/\s+/g, ' ').trim();
      const postcode = plain.match(/\b[1-9]\d{3}\b/)?.[0];
      let addresses = [];
      for (const attempt of [...new Set([query, plain, noPostcode])]) {
        if (attempt.length < 2) continue;
        addresses = await fetchSuggestions(attempt);
        if (sequence !== suggestionSequence) return;
        if (addresses.length) break;
      }
      if (postcode) {
        const sameCode = addresses.filter(item => item.includes(postcode));
        if (sameCode.length) addresses = sameCode;
      }
      if (!addresses.length) {
        status.textContent = 'No address suggestions found. Check the spelling or try a fuller address.';
        return;
      }
      status.textContent = 'Choose the exact house-number address:';
      for (const address of addresses) {
        const button = document.createElement('button');
        button.className = 'garden-suggestion';
        button.type = 'button';
        button.textContent = address;
        button.onclick = () => loadGarden(address);
        suggestions.append(button);
      }
    } catch (error) {
      if (error.name !== 'AbortError' && sequence === suggestionSequence) {
        status.textContent = `Address search failed: ${error.message}`;
      }
    }
  }

  function parseGeometry(value) {
    const geometry = typeof value === 'string' ? JSON.parse(value) : value;
    if (!geometry || !Array.isArray(geometry.coordinates)) throw new Error('The parcel service returned no usable outline.');
    const sourcePolygons = geometry.type === 'Polygon'
      ? [geometry.coordinates]
      : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
    const polygons = sourcePolygons.map(rings => rings
      .filter(ring => Array.isArray(ring))
      .map(ring => ring.map(point => {
        if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
          throw new Error('The parcel outline contains invalid coordinates.');
        }
        return [point[0], point[1]];
      }))
      .filter(ring => ring.length >= 4))
      .filter(rings => rings.length);
    if (!polygons.length) throw new Error('The parcel service returned no drawable polygon.');
    return polygons;
  }

  async function loadGarden(address) {
    const sequence = ++lookupSequence;
    lookupController?.abort();
    const controller = new AbortController();
    lookupController = controller;
    input.value = address;
    clearSuggestions();
    status.textContent = 'Finding the address and its parcel…';
    try {
      const locationUrl = new URL('https://geo.api.vlaanderen.be/Geolocation/v4/Location');
      locationUrl.search = new URLSearchParams({ q: address, c: '1' });
      const locationResponse = await apiJson(locationUrl, controller);
      const location = locationResponse.LocationResult?.[0];
      if (!location) throw new Error('No matching address was returned.');
      if (!location.Housenumber) {
        throw new Error('Choose a suggestion for an individual house number; a street or municipality alone cannot identify one parcel.');
      }
      const x = location.Location?.X_Lambert72;
      const y = location.Location?.Y_Lambert72;
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('The address result has no usable map coordinates.');

      const parcelUrl = new URL('https://geo.api.vlaanderen.be/capakey/v2/parcel');
      parcelUrl.search = new URLSearchParams({
        x: String(x),
        y: String(y),
        geometry: 'full',
        srs: '31370',
        data: 'adp',
        status: 'actual',
      });
      const parcelResponse = await apiJson(parcelUrl, controller);
      if (parcelResponse.result?.succes === false) {
        throw new Error(parcelResponse.result.errorMessage || 'The parcel service could not find a parcel at this address.');
      }
      const polygons = parseGeometry(parcelResponse.geometry?.shape);
      const parsedCenter = typeof parcelResponse.geometry.center === 'string'
        ? JSON.parse(parcelResponse.geometry.center)
        : parcelResponse.geometry.center;
      let center = parsedCenter?.type === 'Point' &&
        Number.isFinite(parsedCenter.coordinates?.[0]) && Number.isFinite(parsedCenter.coordinates?.[1])
        ? parsedCenter.coordinates : null;
      if (!center) {
        const coordinates = polygons.flat(2);
        center = [
          (Math.min(...coordinates.map(point => point[0])) + Math.max(...coordinates.map(point => point[0]))) / 2,
          (Math.min(...coordinates.map(point => point[1])) + Math.max(...coordinates.map(point => point[1]))) / 2,
        ];
      }
      const garden = {
        id: data.gardens.find(item => item.address.toLocaleLowerCase() === (location.FormattedAddress || address).toLocaleLowerCase())?.id || uid(),
        address: location.FormattedAddress || address,
        location: { x, y, type: location.LocationType || '' },
        planning: data.gardens.find(item => item.address.toLocaleLowerCase() === (location.FormattedAddress || address).toLocaleLowerCase())?.planning,
        parcel: {
          capakey: parcelResponse.capakey || '',
          municipalityName: parcelResponse.municipalityName || location.Municipality || '',
          sectionCode: parcelResponse.sectionCode || '',
          center,
          polygons,
        },
      };
      if (sequence !== lookupSequence) return;
      const savedGardenIndex = data.gardens.findIndex(item => item.id === garden.id);
      if (savedGardenIndex < 0) data.gardens.push(garden);
      else data.gardens[savedGardenIndex] = garden;
      data.garden = garden;
      data.activeGardenId = garden.id;
      save();
      status.textContent = data.gardens.length > 1
        ? 'Parcel saved. Switch gardens from the toolbox.'
        : 'Parcel found. Check the outline against your actual garden boundary.';
      renderGardenResult(result, garden);
    } catch (error) {
      if (error.name !== 'AbortError' && sequence === lookupSequence) {
        status.textContent = `Could not load this parcel: ${error.message}`;
      }
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(suggestionTimer);
    suggestionTimer = setTimeout(findSuggestions, 350);
  });
  $('garden-search').onclick = () => {
    clearTimeout(suggestionTimer);
    findSuggestions();
  };
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(suggestionTimer);
      findSuggestions();
    }
  });

  gardenRequestCleanup = () => {
    clearTimeout(suggestionTimer);
    suggestionController?.abort();
    lookupController?.abort();
    suggestionSequence++;
    lookupSequence++;
  };

  if (data.garden) {
    input.value = data.garden.address;
    status.textContent = 'Showing the saved parcel. Search for another address to add a garden.';
    renderGardenResult(result, data.garden);
  } else {
    status.textContent = 'Search for an address, then select an individual house-number result.';
  }
}

function renderGardenResult(container, garden) {
  gardenMapCleanup?.();
  gardenMapCleanup = null;
  const area = garden.parcel.polygons.reduce((sum, polygon) => {
    return sum + polygon.reduce((polygonArea, ring, ringIndex) => {
      let value = 0;
      for (let i = 0; i < ring.length - 1; i++) {
        value += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
      }
      return polygonArea + (ringIndex === 0 ? 1 : -1) * Math.abs(value) / 2;
    }, 0);
  }, 0);
  const safe = esc;

  container.innerHTML = `<section class="card garden-card">
    <header class="garden-card-heading">
      <div>
        <h2>${safe(garden.address)}</h2>
        <p class="muted">${safe(garden.parcel.municipalityName)}${garden.parcel.capakey ? ` · Official parcel ${safe(garden.parcel.capakey)}` : ''}${area ? ` · ${area.toFixed(0)} m²` : ''}</p>
      </div>
    </header>
    <div class="garden-planning"></div>
  </section>`;
  gardenMapCleanup = mountGardenMap(container.querySelector('.garden-planning'), garden, {
    borders: data.borders,
    plants: data.plants,
    onChange: save,
    confirmRemove: message => ask(message, 'Remove'),
    gardens: data.gardens,
    activeGardenId: garden.id,
    onSelectGarden: id => gardenActions?.select(id),
    onRemoveGarden: id => gardenActions?.remove(id),
  });
}

function newBorderDialog() {
  openDialog(`
    <h2>New border</h2>
    <label>Name</label><input type="text" id="nb-name" placeholder="e.g. Front border">
    <div class="dlg-btns"><button class="btn alt" id="nb-cancel">Cancel</button><button class="btn" id="nb-ok">Create</button></div>`,
  d => {
    d.querySelector('#nb-cancel').onclick = closeDialog;
    d.querySelector('#nb-ok').onclick = () => {
      const border = { id: uid(), name: d.querySelector('#nb-name').value.trim() || 'Border', photo: null, points: [], zones: [] };
      data.borders.push(border);
      save();
      closeDialog();
      openEditor(border.id);
    };
  });
}

// ---------- editor ----------
const ICONS = Object.fromEntries(Object.entries({
  eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  pencil: '<path d="M4 20l1-5L16 4l4 4L9 19z"/><path d="M14 6l4 4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  pointMinus: '<circle cx="9" cy="12" r="4"/><path d="M16 12h6"/>',
  ruler: '<rect x="2" y="8" width="20" height="8" rx="1"/><path d="M6 8v4M10 8v3M14 8v4M18 8v3"/>',
  details: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
  oval: '<ellipse cx="12" cy="12" rx="9" ry="6"/>',
  triangle: '<path d="M12 4l9 16H3z"/>',
  tag: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 012-2h9"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>',
  camera: '<path d="M4 7h3l2-3h6l2 3h3a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2V9a2 2 0 012-2z"/><circle cx="12" cy="13" r="3"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="M3 17l5-5 3 3 3-3 7 6"/>',
  toolbox: '<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M9 8V6a1 1 0 011-1h4a1 1 0 011 1v2M3 13h18M11 13v2h2v-2"/>',
}).map(([k, v]) => [k, `<svg viewBox="0 0 24 24" aria-hidden="true">${v}</svg>`]));

function rotatePoints(points, deg, pivot) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return points.map(p => ({ ...p, x: pivot.x + (p.x - pivot.x) * c - (p.y - pivot.y) * s, y: pivot.y + (p.x - pivot.x) * s + (p.y - pivot.y) * c }));
}

function shapePoints(kind, c, w, h) {
  const hw = w / 2, hh = h / 2;
  if (kind === 'rect') return [{ x: c.x - hw, y: c.y - hh }, { x: c.x + hw, y: c.y - hh }, { x: c.x + hw, y: c.y + hh }, { x: c.x - hw, y: c.y + hh }];
  if (kind === 'triangle') return [{ x: c.x, y: c.y - hh }, { x: c.x + hw, y: c.y + hh }, { x: c.x - hw, y: c.y + hh }];
  return Array.from({ length: 12 }, (_, i) => ({ x: c.x + hw * Math.cos(i / 12 * 2 * Math.PI), y: c.y + hh * Math.sin(i / 12 * 2 * Math.PI) }));
}

const EDITOR_TIPS_KEY = 'borderplanner-editor-tips-hidden';

function showBorderPlants(borderId) {
  const border = data.borders.find(b => b.id === borderId);
  if (!border) return showList();
  setNav(null);
  currentEditorId = borderId;
  borderPlantListOpen = true;
  setHeader(`${border.name} · Plant list`, { back: () => openEditor(borderId) });
  main.innerHTML = `<div class="pad page"><h2>Plants in this border</h2>
    <div id="border-list-filter" class="type-filter" aria-label="Show plant types"></div>
    <div id="border-zone-list" class="card border-zone-list"></div></div>`;
  const list = $('border-zone-list');
  const filter = loadTypeFilter();
  function draw() {
    const zones = border.zones.filter(z => zoneVisible(z, data.plants, filter));
    list.innerHTML = zones.length ? zones.map(z => {
      const entries = zoneEntries(z, data.plants, filter).map(rp);
      const dots = [...new Set(entries.map(e => e.color))].map(c => `<i style="background:${esc(c)}"></i>`).join('');
      const plants = entries.length ? entries.map(e => `${esc(e.name)}${e.count ? ' ×' + e.count : ''}`).join(' · ') : 'No plants yet';
      const index = border.zones.indexOf(z) + 1;
      return `<button type="button" class="lg-row" data-z="${esc(z.id)}"><span class="lg-num">${index}</span><span class="lg-main"><b>Zone ${index}</b><small>${plants}</small></span><span class="lg-dots">${dots}</span></button>`;
    }).join('') : '<p class="muted">No zones to show. Use Add plants in the drawing to mark where things grow.</p>';
    list.querySelectorAll('.lg-row').forEach(button => {
      button.onclick = () => {
        const zone = border.zones.find(z => z.id === button.dataset.z);
        if (zone) zoneDialog(border, zone, draw, false);
      };
    });
  }
  mountTypeFilter($('border-list-filter'), filter, draw);
  draw();
}

function openEditor(borderId) {
  const border = data.borders.find(b => b.id === borderId);
  if (!border) return showList();
  setNav(null);
  currentEditorId = borderId;
  borderPlantListOpen = false;
  let zoneClipboard = null;
  const tipsHidden = localStorage.getItem(EDITOR_TIPS_KEY) === '1';
  setHeader(border.name, {
    back: showList,
    actions: [{ label: '⋮', onClick: () => borderMenu(border) }],
  });
  main.innerHTML = `
    <div id="modes" class="mode-bar"></div>
    <div id="stage"><svg id="sat"></svg><svg id="svg"></svg><div id="stage-top"><div class="editor-hint"${tipsHidden ? ' hidden' : ''}><div id="hint" role="status"></div><button type="button" id="hint-close" aria-label="Close tips">×</button></div><button type="button" id="hint-show" aria-label="Toggle tips" title="Toggle tips" aria-expanded="${!tipsHidden}">?</button></div>
      <div class="stage-info"><button type="button" id="add-plants" aria-label="Add plants" title="Add plants">${ICONS.plus}<span>Add plants</span></button>
      <div id="sat-note"></div></div>
      <div class="border-view-controls"><details class="garden-filter border-filter"><summary>${ICONS.filter}<span>Filter</span></summary><div>
          <label><input type="checkbox" id="label-toggle"> Labels</label>
          <label><input type="checkbox" id="sat-toggle"> Satellite view</label>
          <div id="type-filter" aria-label="Show plant types"></div>
        </div></details></div></div>
    <div class="toolbar" id="tools"></div>`;
  const svg = $('svg'), hint = $('hint'), tools = $('tools'), satSvg = $('sat'), satToggle = $('sat-toggle'), labelToggle = $('label-toggle'), typeFilterEl = $('type-filter'), stage = $('stage');

  const st = {
    mode: border.points.length ? 'view' : 'drawBorder', // view | edit | drawBorder | drawZone
    draft: [],
    shape: null,
    shapesOpen: false,
    pendingShape: null,
    pendingPaste: false,
    typeFilter: loadTypeFilter(),
    showLabels: localStorage.getItem('showZoneLabels') !== '0',
    sel: { kind: 'border' },
    selVertex: -1,
    vb: { x: 0, y: 0, w: 500 },
    viewRotation: 0,
  };

  const selZone = () => st.sel.kind === 'zone' ? border.zones.find(z => z.id === st.sel.id) : null;

  const selPts = () => st.sel.kind === 'zone' ? (border.zones.find(z => z.id === st.sel.id)?.points ?? border.points) : border.points;
  const rect = () => svg.getBoundingClientRect();
  const k = () => st.vb.w / rect().width;
  const viewCentre = () => ({ x: st.vb.x + st.vb.w / 2, y: st.vb.y + st.vb.w * rect().height / rect().width / 2 });
  const viewPoint = p => rotatePoints([p], st.viewRotation, viewCentre())[0];
  const unviewPoint = p => rotatePoints([p], -st.viewRotation, viewCentre())[0];
  let lastRect = null;

  function fit() {
    const r = rect();
    const pts = border.points.length ? border.points : [{ x: 0, y: 0 }, { x: 500, y: 350 }];
    const b = bbox(rotatePoints(pts, st.viewRotation, { x: 0, y: 0 }));
    const bw = Math.max(b.maxX - b.minX, 50), bh = Math.max(b.maxY - b.minY, 50);
    const pad = 1.2;
    const w = Math.max(bw * pad, (bh * pad * r.width) / r.height);
    const centre = rotatePoints([{ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 }], -st.viewRotation, { x: 0, y: 0 })[0];
    st.vb = { w, x: centre.x - w / 2, y: centre.y - (w * r.height / r.width) / 2 };
    lastRect = { width: r.width, height: r.height };
  }

  const world = e => {
    const r = rect(), kk = k();
    return unviewPoint({ x: st.vb.x + (e.clientX - r.left) * kk, y: st.vb.y + (e.clientY - r.top) * kk });
  };

  function anchorView(anchor, clientX, clientY) {
    const r = rect(), kk = k();
    const offset = rotatePoints([{ x: (clientX - r.left - r.width / 2) * kk, y: (clientY - r.top - r.height / 2) * kk }], -st.viewRotation, { x: 0, y: 0 })[0];
    st.vb.x = anchor.x - offset.x - st.vb.w / 2;
    st.vb.y = anchor.y - offset.y - st.vb.w * r.height / r.width / 2;
  }

  // Oriented frame of a shape: resize handles on the corners of its (rotated) box plus a rotate handle above it.
  function shapeFrame(points, rot = 0) {
    const pivot = centroid(points), b = bbox(rotatePoints(points, -rot, pivot)), off = 22 * k();
    const back = (x, y) => rotatePoints([{ x, y }], rot, pivot)[0];
    const cx = (b.minX + b.maxX) / 2;
    return {
      pivot,
      box: [back(b.minX, b.minY), back(b.maxX, b.minY), back(b.maxX, b.maxY), back(b.minX, b.maxY)],
      handles: [[b.minX, b.minY, -1, -1], [b.maxX, b.minY, 1, -1], [b.maxX, b.maxY, 1, 1], [b.minX, b.maxY, -1, 1]].map(([x, y, sx, sy]) => ({
        corner: back(x, y), ...back(x + sx * off, y + sy * off),
        uc: { x, y }, ua: { x: sx < 0 ? b.maxX : b.minX, y: sy < 0 ? b.maxY : b.minY }, uoff: { x: sx * off, y: sy * off },
      })),
      rotHandle: { from: back(cx, b.minY), ...back(cx, b.minY - off * 1.8) },
    };
  }

  // ----- satellite background (Flemish aerial imagery anchored to the garden address) -----
  const gardenOf = () => border.geo?.gardenId
    ? data.gardens.find(x => x.id === border.geo.gardenId) ||
      data.gardens.find(x => x.planning?.placements?.some(p => p.borderId === border.id)) || null
    : data.gardens.find(x => x.id === data.activeGardenId) || data.gardens[0] || null;
  const boxCentre = () => {
    const b = bbox(border.points.length ? border.points : [{ x: 0, y: 0 }, { x: 500, y: 350 }]);
    return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  };
  // svg (Lambert, y flipped) = (geo.x, -geo.y) + 0.01 * R(rot) * local
  const resolveGeo = () => {
    const garden = gardenOf();
    if (!garden) return null;
    const c = boxCentre();
    const pl = garden.planning?.placements?.find(p => p.borderId === border.id);
    if (pl) {
      const a = (pl.rotation || 0) * Math.PI / 180;
      return border.geo = { gardenId: garden.id, rot: pl.rotation || 0, x: pl.x - 0.01 * (c.x * Math.cos(a) - c.y * Math.sin(a)), y: pl.y + 0.01 * (c.x * Math.sin(a) + c.y * Math.cos(a)) };
    }
    if (border.geo?.gardenId === garden.id) return border.geo;
    const pc = garden.parcel?.center;
    if (!pc) return null;
    return border.geo = { gardenId: garden.id, rot: 0, x: pc[0] - 0.01 * c.x, y: pc[1] + 0.01 * c.y };
  };
  let geo = border.sat || border.geo ? resolveGeo() : null;
  if (!border.points.length && !border.sat && !border.geo && gardenOf()) {
    geo = resolveGeo();
    if (geo) { border.sat = true; save(); }
  }
  let satKey = '';

  // Keeps a border that is already placed in My Garden in the same spot when its outline changes.
  function keepPlacement() {
    const garden = gardenOf();
    const pl = garden?.planning?.placements?.find(p => p.borderId === border.id);
    if (!pl || !geo || geo.gardenId !== garden.id || border.points.length < 3) return;
    const c = boxCentre(), a = geo.rot * Math.PI / 180;
    const x = geo.x + 0.01 * (c.x * Math.cos(a) - c.y * Math.sin(a)), y = geo.y - 0.01 * (c.x * Math.sin(a) + c.y * Math.cos(a));
    if (Math.abs(x - pl.x) > 1e-6 || Math.abs(y - pl.y) > 1e-6) { pl.x = x; pl.y = y; save(); }
  }

  function renderSat(viewBox, widthPx) {
    const on = !!(border.sat && geo);
    stage.classList.toggle('sat-on', on);
    satToggle.checked = on;
    satSvg.style.display = on ? '' : 'none';
    $('sat-note').textContent = on ? 'Imagery © Digitaal Vlaanderen' : '';
    if (!on) { satKey = ''; satSvg.innerHTML = ''; return; }
    satSvg.setAttribute('viewBox', viewBox.join(' '));
    const [vx, vy, vw, vh] = viewBox, a = geo.rot * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    const world = [[vx, vy], [vx + vw, vy], [vx + vw, vy + vh], [vx, vy + vh]].map(([x, y]) => unviewPoint({ x, y })).map(({ x, y }) => ({ x: geo.x + 0.01 * (x * c - y * s), y: -geo.y + 0.01 * (x * s + y * c) }));
    const minX = Math.min(...world.map(p => p.x)), maxX = Math.max(...world.map(p => p.x));
    const minY = Math.min(...world.map(p => p.y)), maxY = Math.max(...world.map(p => p.y));
    const padX = (maxX - minX) * 0.25, padY = (maxY - minY) * 0.25;
    const tiles = orthoTiles({ x: minX - padX, y: minY - padY, w: maxX - minX + 2 * padX, h: maxY - minY + 2 * padY }, 0.01 * vw / Math.max(widthPx, 1));
    let g = satSvg.querySelector('g');
    if (!g) { g = document.createElementNS('http://www.w3.org/2000/svg', 'g'); satSvg.append(g); satKey = ''; }
    const centre = viewCentre();
    g.setAttribute('transform', `rotate(${st.viewRotation} ${centre.x} ${centre.y}) scale(100) rotate(${-geo.rot}) translate(${-geo.x} ${geo.y})`);
    if (tiles.key !== satKey) {
      satKey = tiles.key;
      g.innerHTML = tiles.markup;
    }
  }

  mountTypeFilter(typeFilterEl, st.typeFilter, () => {
    const z = selZone();
    if (z && !zoneShown(z)) { st.sel = { kind: 'border' }; st.selVertex = -1; }
    update();
  }, { checkboxes: true });

  const syncLabelToggle = () => {
    labelToggle.checked = st.showLabels;
  };
  syncLabelToggle();
  labelToggle.onchange = () => {
    st.showLabels = labelToggle.checked;
    localStorage.setItem('showZoneLabels', st.showLabels ? '1' : '0');
    syncLabelToggle(); render();
  };

  satToggle.onchange = () => {
    if (!(border.sat && geo)) {
      geo = resolveGeo();
      if (!geo) {
        notify(border.geo?.gardenId
          ? 'The border’s saved garden is unavailable. Restore that garden or place this older border in an existing garden first.'
          : 'Search your address in the My Garden tab first. The satellite image is placed using your garden address.');
        satToggle.checked = false;
        return;
      }
      border.sat = true;
    } else {
      delete border.sat;
    }
    save(); update();
  };
  function render() {
    const r = rect(), kk = k();
    if (!r.width || !r.height) return;
    if (lastRect && (lastRect.width !== r.width || lastRect.height !== r.height)) {
      st.vb.y += st.vb.w * (lastRect.height / lastRect.width - r.height / r.width) / 2;
    }
    lastRect = { width: r.width, height: r.height };
    const { vb } = st;
    const vh = vb.w * r.height / r.width;
    svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vh}`);
    renderSat([vb.x, vb.y, vb.w, vh], r.width);
    const length = cm => cm > 0 && cm < 0.1 ? '<0.1 cm' : cm < 100 ? `${Number(cm.toFixed(cm < 10 ? 1 : 0))} cm` : `${Number((cm / 100).toFixed(2))} m`;
    const points = st.mode === 'drawBorder' ? st.draft : st.mode === 'placeShape' && st.shape?.target === 'border' ? st.shape.points : border.points;
    const satOn = !!(border.sat && geo);
    const px = n => n * kk;
    const poly = pts => pts.map(p => `${p.x},${p.y}`).join(' ');
    const layout = createLabelLayout(svg, vb);
    const labels = { width: layout.width, place: (x, y, width, height) => {
      const p = viewPoint({ x, y });
      return layout.place(p.x, p.y, width, height);
    } };
    const zoneLabels = [];
    let s = '';
    const minor = vb.w < 600 ? 10 : vb.w < 2500 ? 50 : 100;
    if (!satOn) {
      s += `<defs><pattern id="g" width="${minor}" height="${minor}" patternUnits="userSpaceOnUse"><path d="M${minor} 0H0V${minor}" fill="none" stroke="#dfe7d6" stroke-width="${px(1)}"/></pattern>
      <pattern id="g2" width="100" height="100" patternUnits="userSpaceOnUse"><path d="M100 0H0V100" fill="none" stroke="#c5d1ba" stroke-width="${px(1.2)}"/></pattern></defs>`;
      s += `<rect x="${vb.x - 1e4}" y="${vb.y - 1e4}" width="2e4" height="2e4" fill="url(#g)"/><rect x="${vb.x - 1e4}" y="${vb.y - 1e4}" width="2e4" height="2e4" fill="url(#g2)"/>`;
    }

    if (border.points.length >= 3) {
      const bsel = st.mode === 'edit' && st.sel.kind === 'border';
      s += `<polygon points="${poly(border.points)}" fill="#e3edd2" fill-opacity="${satOn ? .2 : 1}" stroke="${bsel ? '#d6730a' : satOn ? '#fff' : '#5b7a43'}" stroke-width="${px(bsel ? 3 : 2.5)}" stroke-linejoin="round"/>`;
    }
    for (const z of border.zones) {
      if (!zoneShown(z)) continue;
      const entries = zoneEntries(z, data.plants, st.typeFilter);
      const col = entries.map(rp).find(p => p.color)?.color ?? '#9aa39a';
      const zsel = st.mode === 'edit' && st.sel.kind === 'zone' && st.sel.id === z.id;
      s += `<polygon points="${poly(z.points)}" fill="${col}" fill-opacity=".55" stroke="${zsel ? '#d6730a' : col}" stroke-width="${px(zsel ? 3 : 2)}" stroke-linejoin="round"/>`;
      if (st.showLabels) {
        const label = zonePlantNames(entries);
        if (label && labelFitsZone(z.points, 1 / kk)) zoneLabels.push({ center: centroid(z.points), label, col });
      }
    }
    for (const { center: c, label, col } of zoneLabels) {
      const pw = labels.width(label, 12, 600) + 18;
      if (labels.place(c.x, c.y, pw, 22)) {
        s += `<g class="editor-plant-label" pointer-events="none" transform="rotate(${-st.viewRotation} ${c.x} ${c.y})"><rect x="${c.x - px(pw / 2)}" y="${c.y - px(11)}" width="${px(pw)}" height="${px(22)}" rx="${px(11)}" fill="#fff" fill-opacity=".94" stroke="${col}" stroke-width="${px(1.5)}"/><text x="${c.x}" y="${c.y}" font-size="${px(12)}" font-weight="600" text-anchor="middle" dominant-baseline="central" fill="#1f2a22">${esc(label)}</text></g>`;
      }
    }
    if (points.length >= 2) {
      const closed = points !== st.draft && points.length >= 3;
      const screen = p => { const q = viewPoint(p); return { x: (q.x - vb.x) / kk, y: (q.y - vb.y) / kk }; };
      const edges = points.slice(0, closed ? points.length : -1).map((a, i) => {
        const b = points[(i + 1) % points.length], d = dist(a, b);
        return { a, b, d, i };
      });
      const winding = closed ? Math.sign(points.reduce((sum, p, i) => {
        const q = points[(i + 1) % points.length];
        return sum + p.x * q.y - q.x * p.y;
      }, 0)) || 1 : 1;
      const obstacles = [...stage.querySelectorAll('.editor-hint:not([hidden]), #hint-show, .stage-info, .border-view-controls, .border-filter[open] > div')]
        .map(el => el.getBoundingClientRect())
        .filter(box => box.width && box.height)
        .map(box => ({ left: box.left - r.left, right: box.right - r.left, top: box.top - r.top, bottom: box.bottom - r.top }));
      const handles = st.mode === 'edit' ? selPts().flatMap((p, i, pts) => [p, { x: (p.x + pts[(i + 1) % pts.length].x) / 2, y: (p.y + pts[(i + 1) % pts.length].y) / 2 }]) : [];
      if (st.mode === 'placeShape' && st.shape) {
        const frame = shapeFrame(st.shape.points, st.shape.rot || 0);
        handles.push(...frame.handles, frame.rotHandle);
      }
      const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const crosses = (a, b, box) => {
        let low = 0, high = 1;
        for (const [start, delta, min, max] of [[a.x, b.x - a.x, box.left, box.right], [a.y, b.y - a.y, box.top, box.bottom]]) {
          if (!delta) { if (start < min || start > max) return false; }
          else {
            const t1 = (min - start) / delta, t2 = (max - start) / delta;
            low = Math.max(low, Math.min(t1, t2)); high = Math.min(high, Math.max(t1, t2));
            if (low > high) return false;
          }
        }
        return true;
      };
      const segments = edges.map(({ a, b }) => [screen(a), screen(b)]);
      for (const { a, b, d, i } of [...edges].sort((a, b) => b.d - a.d)) {
        if (!d) continue;
        const text = length(d), width = labels.width(text, 11, 600) + 14, height = 20;
        const tx = (b.x - a.x) / d, ty = (b.y - a.y) / d;
        const screenTangent = rotatePoints([{ x: tx, y: ty }], st.viewRotation, { x: 0, y: 0 })[0];
        if (d / kk < Math.abs(screenTangent.x) * width + Math.abs(screenTangent.y) * height + 24) continue;
        const nx = winding * ty, ny = -winding * tx;
        const offset = Math.abs(screenTangent.y) * width / 2 + Math.abs(screenTangent.x) * height / 2 + (st.mode === 'edit' ? 14 : 6);
        for (const side of [1, -1]) {
          const x = (a.x + b.x) / 2 + px(nx * offset * side), y = (a.y + b.y) / 2 + px(ny * offset * side);
          const c = screen({ x, y }), box = { left: c.x - width / 2, right: c.x + width / 2, top: c.y - height / 2, bottom: c.y + height / 2 };
          if (obstacles.some(obstacle => overlaps(box, obstacle))) continue;
          if (segments.some(([p, q]) => crosses(p, q, box))) continue;
          if (handles.some(p => { const h = screen(p); return h.x >= box.left - 14 && h.x <= box.right + 14 && h.y >= box.top - 14 && h.y <= box.bottom + 14; })) continue;
          if (!labels.place(x, y, width, height)) continue;
          s += `<g class="border-edge-label" data-edge="${i}" pointer-events="none" transform="rotate(${-st.viewRotation} ${x} ${y})"><rect x="${x - px(width / 2)}" y="${y - px(height / 2)}" width="${px(width)}" height="${px(height)}" rx="${px(10)}" stroke-width="${px(1)}"/><text x="${x}" y="${y}" font-size="${px(11)}" text-anchor="middle" dominant-baseline="central">${esc(text)}</text></g>`;
          break;
        }
      }
    }
    // draft
    if (st.draft.length) {
      s += `<polyline points="${poly(st.draft)}" fill="none" stroke="#d6730a" stroke-width="${px(2.5)}" stroke-dasharray="${px(6)}"/>`;
      st.draft.forEach((p, i) => { s += `<circle cx="${p.x}" cy="${p.y}" r="${px(i === 0 ? 9 : 6)}" fill="${i === 0 ? '#2f6b3a' : '#d6730a'}"/>`; });
    }
    // quick shape being placed
    if (st.mode === 'placeShape' && st.shape) {
      s += `<polygon points="${poly(st.shape.points)}" fill="#d6730a" fill-opacity=".3" stroke="#d6730a" stroke-width="${px(2.5)}" stroke-dasharray="${px(6)}" stroke-linejoin="round"/>`;
      if (st.shape.kind === 'circle') {
        st.shape.points.forEach((point, index) => {
          s += `<circle data-shape-vertex="${index}" cx="${point.x}" cy="${point.y}" r="${px(6)}" fill="#fff" stroke="#d6730a" stroke-width="${px(2)}"/>`;
        });
      }
    }
    const holder = st.mode === 'placeShape' ? st.shape : st.mode === 'edit' ? selZone() : null;
    if (holder) {
      const fr = shapeFrame(holder.points, holder.rot || 0);
      s += `<polygon points="${poly(fr.box)}" fill="none" stroke="#d6730a" stroke-width="${px(1)}" stroke-dasharray="${px(4)}" opacity=".7"/>`;
      for (const h of fr.handles) {
        const r = px(8);
        s += `<line x1="${h.corner.x}" y1="${h.corner.y}" x2="${h.x}" y2="${h.y}" stroke="#d6730a" stroke-width="${px(1)}" opacity=".7"/><rect x="${h.x - r}" y="${h.y - r}" width="${2 * r}" height="${2 * r}" rx="${px(2)}" fill="#fff" stroke="#d6730a" stroke-width="${px(2)}" transform="rotate(${holder.rot || 0} ${h.x} ${h.y})"/>`;
      }
      const rh = fr.rotHandle;
      s += `<line x1="${rh.from.x}" y1="${rh.from.y}" x2="${rh.x}" y2="${rh.y}" stroke="#d6730a" stroke-width="${px(1)}" opacity=".7"/><circle cx="${rh.x}" cy="${rh.y}" r="${px(10)}" fill="#fff" stroke="#d6730a" stroke-width="${px(2)}"/><path d="M${rh.x - px(4)} ${rh.y + px(1)}a${px(4)} ${px(4)} 0 1 1 ${px(2)} ${px(3)}" fill="none" stroke="#d6730a" stroke-width="${px(1.6)}" stroke-linecap="round"/>`;
    }
    // handles
    if (st.mode === 'edit') {
      const pts = selPts();
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2, pr = px(9), pl = px(4);
        s += `<circle cx="${mx}" cy="${my}" r="${pr}" fill="#fff" stroke="#d6730a" stroke-width="${px(1.5)}"/><path d="M${mx - pl} ${my}H${mx + pl}M${mx} ${my - pl}V${my + pl}" stroke="#d6730a" stroke-width="${px(2)}" stroke-linecap="round"/>`;
      });
      pts.forEach((p, i) => {
        const sel = i === st.selVertex;
        s += `<circle cx="${p.x}" cy="${p.y}" r="${px(sel ? 13 : 11)}" fill="${sel ? '#b3382c' : '#d6730a'}" stroke="#fff" stroke-width="${px(2.5)}"/>`;
      });
    }
    const centre = viewCentre();
    svg.innerHTML = `<g transform="rotate(${st.viewRotation} ${centre.x} ${centre.y})">${s}</g>`;
  }

  function renderTools() {
    const btn = (icon, label, { on, fn, disabled, kind, text } = {}) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = ICONS[icon] + (text ? `<span>${typeof text === 'string' ? esc(text) : esc(label)}</span>` : '');
      b.title = label;
      b.setAttribute('aria-label', label);
      b.classList.toggle('on', !!on);
      if (on !== undefined) b.setAttribute('aria-pressed', String(!!on));
      if (kind) b.classList.add(kind);
      if (text) b.classList.add('with-text');
      b.disabled = !!disabled;
      b.onclick = fn;
      return b;
    };
    tools.innerHTML = '';
    const hasBorder = border.points.length >= 3;
    const drawing = st.mode === 'drawBorder' || st.mode === 'drawZone';
    const goMode = m => () => { st.mode = m; st.draft = []; st.shape = null; st.pendingShape = null; st.pendingPaste = false; st.selVertex = -1; st.shapesOpen = false; update(); };

    // each group: [label, buttons, optional class]
    const groups = [];
    if (st.mode === 'placeShape') {
      const cancel = goMode(st.shape.target === 'border' ? 'drawBorder' : 'drawZone');
      groups.push(
        ['Place shape', [btn('check', 'Place shape', { fn: confirmShape, kind: 'primary', text: true }), btn('x', 'Cancel', { fn: cancel, text: true })]],
      );
      if (st.shape.kind !== 'circle') groups.push(['Size', [btn('ruler', 'Type exact size', { fn: sizeDialog, text: true })]]);
    } else if (drawing) {
      const first = !st.draft.length;
      if (first && st.mode === 'drawZone') {
        groups.push(['Zone shape', [
          btn('pencil', 'Free draw', { on: !st.pendingShape && !st.pendingPaste, fn: () => { st.pendingShape = null; st.pendingPaste = false; update(); }, text: true }),
          btn('oval', 'Circle', { on: st.pendingShape === 'circle', fn: () => startShape('circle'), text: true }),
        ]]);
      } else if (first) {
        const shapes = [btn('toolbox', 'Ready-made shapes', { on: st.shapesOpen, fn: () => { st.shapesOpen = !st.shapesOpen; renderTools(); }, text: true })];
        if (st.shapesOpen) shapes.push(
          btn('rect', 'Rectangle', { on: st.pendingShape === 'rect', fn: () => startShape('rect'), text: true }),
          btn('oval', 'Oval', { on: st.pendingShape === 'oval', fn: () => startShape('oval'), text: true }),
          btn('triangle', 'Triangle', { on: st.pendingShape === 'triangle', fn: () => startShape('triangle'), text: true }),
        );
        groups.push(['Toolbox', shapes]);
      }
      if (!(st.mode === 'drawZone' && st.pendingShape === 'circle')) {
        groups.push([st.mode === 'drawZone' ? 'New zone' : 'Border outline', [
          btn('check', st.draft.length < 3 ? `Finish (${st.draft.length}/3 corners)` : 'Finish shape', { fn: finishDraft, disabled: st.draft.length < 3, kind: 'primary', text: true }),
          btn('undo', 'Undo last corner', { fn: () => { st.draft.pop(); update(); }, disabled: !st.draft.length, text: true }),
          ...(st.mode === 'drawZone' ? [btn('x', 'Cancel', { fn: goMode('view'), text: true })] : []),
        ]]);
      }
    } else if (st.mode === 'edit') {
      const isZone = st.sel.kind === 'zone', zn = selZone();
      if (st.pendingPaste) {
        groups.push(['Copy zone', [btn('x', 'Cancel copy', { fn: () => { st.pendingPaste = false; update(); }, text: true })], 'corner-tools']);
      } else {
        const pts = selPts(), point = pts[st.selVertex];
        const label = point ? `Corner ${st.selVertex + 1}` : isZone ? `Selected: zone ${border.zones.indexOf(zn) + 1}` : 'Selected: border';
        const buttons = [
          btn('trash', 'Remove corner', { fn: deleteVertex, disabled: !point || pts.length <= 3, kind: 'danger', text: true }),
        ];
        if (isZone) {
          buttons.push(
            btn('copy', 'Copy zone', { fn: () => { zoneClipboard = JSON.parse(JSON.stringify(zn)); st.pendingPaste = true; st.selVertex = -1; notify('Tap where you want to paste the copied zone.'); update(); }, text: 'Copy' }),
            btn('trash', 'Delete zone', {
              kind: 'danger', text: true,
              fn: async () => {
                if (await ask('Delete this zone and its plants?')) {
                  border.zones = border.zones.filter(z => z.id !== st.sel.id);
                  st.sel = { kind: 'border' }; st.selVertex = -1; save(); update();
                }
              },
            }),
          );
        } else {
          buttons.push(btn('trash', 'Delete border', { fn: () => deleteBorder(border), kind: 'danger', text: true }));
        }
        groups.push([label, buttons, 'corner-tools']);
      }
    }
    if (groups.length) {
      const row = document.createElement('div');
      row.className = 'tool-actions';
      for (const [name, buttons, className] of groups) {
        const g = document.createElement('div');
        g.className = 'tool-group';
        if (className) g.classList.add(className);
        const label = document.createElement('span');
        label.className = 'tool-label';
        label.textContent = name;
        const inner = document.createElement('div');
        inner.className = 'tool-btns';
        inner.append(...buttons);
        g.append(label, inner);
        row.append(g);
      }
      tools.append(row);
    }

    const modes = document.createElement('div');
    modes.className = 'tool-modes';
    const modeOn = m => st.mode === m || (m === 'drawZone' && st.mode === 'placeShape' && st.shape?.target === 'zone');
    modes.append(
      btn('eye', 'View Border', { on: modeOn('view'), fn: goMode('view'), disabled: !hasBorder, text: true }),
      btn('pencil', 'Edit Border', { on: modeOn('edit'), fn: goMode('edit'), disabled: !hasBorder, text: true }),
    );
    const modeBar = $('modes');
    modeBar.replaceChildren(modes);
    if (st.mode === 'view') {
      const views = document.createElement('div');
      views.className = 'border-views';
      views.append(
        btn('eye', 'Drawing', { on: true, fn: () => {}, text: true }),
        btn('list', 'Plant list', { on: false, fn: () => showBorderPlants(borderId), text: true }),
      );
      modeBar.append(views);
    }
    const addPlants = $('add-plants');
    addPlants.disabled = !hasBorder || modeOn('drawZone');
    addPlants.classList.toggle('on', modeOn('drawZone'));
    addPlants.setAttribute('aria-pressed', String(modeOn('drawZone')));
    addPlants.onclick = goMode('drawZone');
    const n = st.draft.length, drawTitle = st.mode === 'drawBorder' ? 'Draw the border' : 'Mark the planted area';
    const closeHelp = n < 3 ? `Tap ${3 - n} more to make a shape.` : 'Keep tapping corners, or tap the green first point (or Finish) to close it.';
    const H = {
      view: border.zones.length ? ['View', 'Tap a zone to see its plants. Drag to pan, pinch to zoom. Rotate by dragging the middle mouse button sideways or twisting two fingers.'] : ['Nothing planted yet', 'Tap “Add plants” to mark where you planted something. Rotate by dragging the middle mouse button sideways or twisting two fingers.'],
      edit: st.selVertex >= 0 ? [`Corner ${st.selVertex + 1} selected`, selPts().length <= 3 ? 'Drag to move it. A shape needs at least 3 corners.' : 'Drag it to move it, or use the corner tools in the toolbar.']
        : st.sel.kind === 'zone' ? ['Editing a zone', 'Drag the zone to move it · drag a corner to reshape · tap a + to add a corner · square handles resize · round handle rotates.']
        : ['Editing the border', 'Drag a corner to move it · tap a + to add a corner · tap a corner to remove it. Tap a zone to edit that instead.'],
      drawBorder: n ? [`${n} corner${n === 1 ? '' : 's'} placed`, closeHelp] : [drawTitle, 'Tap each corner of the bed in order, or pick a ready-made shape.'],
      drawZone: n ? [`${n} corner${n === 1 ? '' : 's'} placed`, closeHelp] : [drawTitle, 'Drag to draw, tap corners, or choose Circle. Rotate by dragging the middle mouse button sideways or twisting two fingers.'],
      placeShape: ['Position the shape', st.shape?.kind === 'circle' ? 'Drag the points to reshape · square handles resize · round handle rotates.' : 'Drag to move · square handles resize · round handle rotates. Press Place shape when it fits.'],
    };
    const [ht, hx] = st.pendingPaste ? ['Tap the map', 'Tap where you want to paste the copied zone.'] : st.pendingShape ? ['Tap the map', 'Tap where you want to put the shape.'] : H[st.mode];
    hint.innerHTML = `<b>${esc(ht)}</b><span>${esc(hx)}</span>`;
  }
  $('hint-close').onclick = () => {
    $('hint-close').parentElement.hidden = true;
    $('hint-show').setAttribute('aria-expanded', 'false');
    localStorage.setItem(EDITOR_TIPS_KEY, '1');
  };
  $('hint-show').onclick = () => {
    const panel = $('hint-close').parentElement;
    panel.hidden = !panel.hidden;
    $('hint-show').setAttribute('aria-expanded', String(!panel.hidden));
    localStorage.setItem(EDITOR_TIPS_KEY, panel.hidden ? '1' : '0');
  };

  function pasteZoneAt(c) {
    st.pendingPaste = false;
    const src = zoneClipboard, from = centroid(src.points), dx = c.x - from.x, dy = c.y - from.y;
    const zone = { ...JSON.parse(JSON.stringify(src)), id: uid(), points: src.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy })) };
    zone.plants = zone.plants.map(p => ({ ...p, id: uid() }));
    border.zones.push(zone);
    st.sel = { kind: 'zone', id: zone.id };
    st.selVertex = -1;
    save(); update();
  }

  // Picking a shape only arms it; the shape is placed where the user taps next.
  function startShape(kind) {
    st.pendingShape = kind;
    st.pendingPaste = false;
    st.shapesOpen = false;
    update();
  }

  function placeShapeAt(kind, c) {
    st.pendingShape = null;
    const onBorder = border.points.length < 3;
    let w, h;
    if (onBorder) {
      const vh = st.vb.w * rect().height / rect().width;
      w = Math.round(st.vb.w * 0.4 / 10) * 10; h = Math.round(Math.min(st.vb.w * 0.3, vh * 0.5) / 10) * 10;
    } else {
      const b = bbox(border.points);
      w =  Math.min(Math.max((b.maxX - b.minX) * 0.3, 40), b.maxX - b.minX);
      h = Math.min(Math.max((b.maxY - b.minY) * 0.3, 40), b.maxY - b.minY);
    }
    if (kind === 'circle') {
      // The circle is a polygon, so size its actual area rather than an ideal circle's area.
      w = h = onBorder ? Math.min(w, h) : Math.sqrt(10000 / polygonArea(shapePoints(kind, { x: 0, y: 0 }, 1, 1)));
    }
    st.shape = { kind, target: onBorder ? 'border' : 'zone', points: shapePoints(kind, c, w, h) };
    st.shapesOpen = false;
    st.mode = 'placeShape';
    update();
  }

  function confirmShape() {
    if (st.shape.target === 'border') {
      border.points = st.shape.points;
      st.shape = null; st.mode = 'view';
      save(); fit(); update();
      return;
    }
    addZone(st.shape.points, st.shape.rot);
  }

  function sizeDialog() {
    const sh = st.shape, rot = sh.rot || 0;
    const fr = shapeFrame(sh.points, rot);
    const w0 = dist(fr.box[0], fr.box[1]), h0 = dist(fr.box[1], fr.box[2]);
    const [wl, hl] = sh.kind === 'triangle' ? ['Base', 'Height'] : ['Width', 'Length'];
    openDialog(`<h2>Distances</h2>
      <div class="row"><div class="grow"><label>${wl} (m)</label><input type="number" id="sz-w" step="0.01" min="0.1" value="${m2(w0)}"></div>
      <div class="grow"><label>${hl} (m)</label><input type="number" id="sz-h" step="0.01" min="0.1" value="${m2(h0)}"></div></div>
      <div class="dlg-btns"><button class="btn alt" id="sz-cancel">Cancel</button><button class="btn" id="sz-ok">Apply</button></div>`,
    d => {
      d.querySelector('#sz-cancel').onclick = closeDialog;
      d.querySelector('#sz-ok').onclick = () => {
        const w = parseFloat(d.querySelector('#sz-w').value) * 100, h = parseFloat(d.querySelector('#sz-h').value) * 100;
        if (!(w >= 10 && h >= 10)) { notify('Please enter the distances.'); return; }
        const mid = { x: (fr.box[0].x + fr.box[2].x) / 2, y: (fr.box[0].y + fr.box[2].y) / 2 };
        const scaled = rotatePoints(sh.points, -rot, mid).map(p => ({ x: mid.x + (p.x - mid.x) * w / w0, y: mid.y + (p.y - mid.y) * h / h0 }));
        sh.points = rotatePoints(scaled, rot, mid);
        closeDialog(); update();
      };
    });
  }

  function addZone(points, rot) {
    const zone = { id: uid(), name: '', light: '', water: '', points, plants: [] };
    if (rot) zone.rot = rot;
    border.zones.push(zone);
    st.draft = []; st.shape = null; st.mode = 'view'; save(); update();
    zoneDialog(border, zone, update, true);
  }

  function update() { keepPlacement(); renderTools(); render(); }

  function finishDraft() {
    if (st.draft.length < 3) return;
    if (st.mode === 'drawBorder') {
      border.points = st.draft;
      st.mode = 'view';
      st.draft = [];
      save(); fit(); update();
    } else {
      addZone(st.draft);
    }
  }

  function deleteVertex() {
    const pts = selPts();
    if (st.selVertex >= 0 && pts.length > 3) { pts.splice(st.selVertex, 1); st.selVertex = -1; save(); update(); }
  }

  // ----- pointer handling: pan, zoom, rotate view, drag vertices, tap -----
  const ptrs = new Map();
  let g = null; // current single-pointer gesture
  let pinch = null;

  const dpx = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / k();

  svg.addEventListener('pointerdown', e => {
    if ((e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) || ptrs.size >= 2) return;
    if (e.pointerType === 'mouse' && e.button === 1) e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) {
      if (g?.type === 'freehand') st.draft = [];
      if (g?.type === 'vertex') {
        selPts().splice(0, selPts().length, ...g.backup);
        st.selVertex = -1;
      } else if (['shape-vertex', 'move', 'rotate', 'scale'].includes(g?.type)) {
        g.holder.points = g.backup;
        if (g.type === 'rotate') {
          if (g.rotBefore === undefined) delete g.holder.rot;
          else g.holder.rot = g.rotBefore;
        }
      }
      const [a, b] = [...ptrs.values()];
      const mid = { clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 };
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      pinch = { d: Math.max(d, 1), w: st.vb.w, anchor: world(mid), angle: d > 8 ? Math.atan2(b.y - a.y, b.x - a.x) : null };
      g = { type: 'none', moved: true };
      update();
      return;
    }
    if (e.pointerType === 'mouse' && e.button === 1) {
      g = { type: 'view-rotate', sx: e.clientX, rotation: st.viewRotation, moved: true, keep: true };
      return;
    }
    const pt = world(e);
    g = { type: 'pan', sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, moved: false, t: Date.now(), pt };
    if (st.pendingPaste) return;
    if (st.mode === 'drawZone' && !st.draft.length && !st.pendingShape && !st.pendingPaste) {
      g.type = 'freehand';
      g.points = [pt];
      return;
    }
    const holder = st.mode === 'placeShape' ? st.shape : st.mode === 'edit' ? selZone() : null;
    if (holder) {
      if (st.mode === 'placeShape' && holder.kind === 'circle') {
        let nearest = -1, distance = 12;
        holder.points.forEach((point, index) => {
          const d = dpx(point, pt);
          if (d < distance) { nearest = index; distance = d; }
        });
        if (nearest >= 0) {
          Object.assign(g, { type: 'shape-vertex', holder, i: nearest, keep: true, backup: holder.points.map(p => ({ ...p })) });
          return;
        }
      }
      const fr = shapeFrame(holder.points, holder.rot || 0);
      const rh = fr.rotHandle;
      if (dpx(rh, pt) < 18) {
        Object.assign(g, { type: 'rotate', holder, keep: true, pivot: fr.pivot, rot0: holder.rot || 0, rotBefore: holder.rot, a0: Math.atan2(pt.y - fr.pivot.y, pt.x - fr.pivot.x), backup: holder.points.map(p => ({ ...p })) });
        return;
      }
      const hd = fr.handles.find(h => dpx(h, pt) < 16);
      if (hd) {
        Object.assign(g, { type: 'scale', holder, keep: true, backup: holder.points.map(p => ({ ...p })), pivot: fr.pivot, rot: holder.rot || 0, uc: hd.uc, ua: hd.ua, uoff: hd.uoff });
        return;
      }
      if (st.mode === 'placeShape') {
        if (pointInPolygon(pt, holder.points)) Object.assign(g, { type: 'move', holder, backup: holder.points.map(p => ({ ...p })) });
        return;
      }
    }
    if (st.mode === 'edit') {
      const pts = selPts();
      const zone = selZone();
      g.backup = pts.map(p => ({ ...p }));
      const vi = pts.findIndex(p => dpx(p, pt) < 18);
      if (vi >= 0) { g.type = 'vertex'; g.keep = true; g.i = vi; st.selVertex = vi; renderTools(); render(); return; }
      const mi = pts.findIndex((p, i) => dpx({ x: (p.x + pts[(i + 1) % pts.length].x) / 2, y: (p.y + pts[(i + 1) % pts.length].y) / 2 }, pt) < 16);
      if (mi >= 0) {
        const q = pts[(mi + 1) % pts.length];
        pts.splice(mi + 1, 0, { x: (pts[mi].x + q.x) / 2, y: (pts[mi].y + q.y) / 2 });
        g.type = 'vertex'; g.i = mi + 1; st.selVertex = mi + 1; g.moved = true; renderTools(); render();
      } else if (zone && pointInPolygon(pt, zone.points)) {
        g.type = 'move'; g.holder = zone;
      }
    }
  });

  svg.addEventListener('pointermove', e => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && ptrs.size >= 2) {
      const [a, b] = [...ptrs.values()];
      const nd = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      if (nd > 8 && pinch.angle !== null) {
        const delta = angle - pinch.angle;
        st.viewRotation += Math.atan2(Math.sin(delta), Math.cos(delta)) * 180 / Math.PI;
      }
      pinch.angle = nd > 8 ? angle : null;
      st.vb.w = Math.min(Math.max(pinch.w * pinch.d / nd, 30), 50000);
      anchorView(pinch.anchor, (a.x + b.x) / 2, (a.y + b.y) / 2);
      render();
      return;
    }
    if (!g) return;
    if (g.type === 'view-rotate') {
      st.viewRotation = g.rotation + (e.clientX - g.sx) * 0.5;
      render();
      return;
    }
    if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > 6) g.moved = true;
    if (g.type === 'freehand') {
      if (g.moved) {
        const point = world(e);
        if (dpx(g.points[g.points.length - 1], point) >= 4) {
          g.points.push(point);
          st.draft = [...g.points];
          render();
        }
      }
    } else if (g.type === 'shape-vertex') {
      g.holder.points[g.i] = world(e);
      render();
    } else if (g.type === 'vertex') {
      let p = world(e);
      selPts()[g.i] = { x: p.x, y: p.y };
      render();
    } else if (g.type === 'move' && g.moved) {
      const p = world(e);
      const dx = p.x - g.pt.x, dy = p.y - g.pt.y;
      g.holder.points = g.backup.map(q => ({ x: q.x + dx, y: q.y + dy }));
      render();
    } else if (g.type === 'rotate') {
      const p = world(e);
      let r = ((g.rot0 + (Math.atan2(p.y - g.pivot.y, p.x - g.pivot.x) - g.a0) * 180 / Math.PI) % 360 + 360) % 360;
      const snapped = Math.round(r / 15) * 15;
      if (Math.abs(snapped - r) < 4) r = snapped % 360;
      g.holder.points = rotatePoints(g.backup, r - g.rot0, g.pivot);
      g.holder.rot = r;
      g.moved = true;
      render();
    } else if (g.type === 'scale') {
      const u = rotatePoints([world(e)], -g.rot, g.pivot)[0];
      const factor = (now, anchor, corner) => {
        const ext = corner - anchor;
        if (Math.abs(ext) < 1) return 1;
        return Math.max((now - anchor) / ext, 20 / Math.abs(ext));
      };
      const fx = factor(u.x - g.uoff.x, g.ua.x, g.uc.x), fy = factor(u.y - g.uoff.y, g.ua.y, g.uc.y);
      const scaled = rotatePoints(g.backup, -g.rot, g.pivot).map(q => ({ ...q, x: g.ua.x + (q.x - g.ua.x) * fx, y: g.ua.y + (q.y - g.ua.y) * fy }));
      g.holder.points = rotatePoints(scaled, g.rot, g.pivot);
      render();
    } else if (g.type === 'pan' && g.moved) {
      const kk = k();
      const delta = rotatePoints([{ x: (e.clientX - g.lx) * kk, y: (e.clientY - g.ly) * kk }], -st.viewRotation, { x: 0, y: 0 })[0];
      st.vb.x -= delta.x;
      st.vb.y -= delta.y;
      g.lx = e.clientX; g.ly = e.clientY;
      render();
    }
  });

  const endPtr = e => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    if (ptrs.size > 0) { if (g) g.moved = true; return; }
    const done = g; g = null;
    if (!done) return;
    if (done.type === 'freehand') {
      if (e.type !== 'pointerup') { st.draft = []; update(); return; }
      if (!done.moved) { onTap(done.pt); return; }
      if (done.points.length < 3 || polygonArea(done.points) < k() * k()) {
        st.draft = []; update(); notify('Draw an enclosed area for the plants.'); return;
      }
      addZone(done.points);
      return;
    }
    if (done.type === 'shape-vertex') {
      if (e.type !== 'pointerup') done.holder.points = done.backup;
      update(); return;
    }
    if (done.type === 'vertex' || done.type === 'scale' || (done.type === 'move' && done.moved) || (done.type === 'rotate' && done.moved)) {
      const zone = st.mode === 'edit' ? selZone() : null;
      if (zone && done.type === 'vertex') delete zone.rot;
      save(); update(); return;
    }
    if (!done.moved && !done.keep && e.type === 'pointerup') onTap(done.pt);
  };
  svg.addEventListener('pointerup', endPtr);
  svg.addEventListener('pointercancel', endPtr);

  svg.addEventListener('wheel', e => {
    e.preventDefault();
    const anchor = world(e);
    st.vb.w = Math.min(Math.max(st.vb.w * (e.deltaY > 0 ? 1.15 : 1 / 1.15), 30), 50000);
    anchorView(anchor, e.clientX, e.clientY);
    render();
  }, { passive: false });

  const zoneShown = z => zoneVisible(z, data.plants, st.typeFilter);

  function topZoneAt(pt) {
    for (let i = border.zones.length - 1; i >= 0; i--) if (zoneShown(border.zones[i]) && pointInPolygon(pt, border.zones[i].points)) return border.zones[i];
    return null;
  }

  function onTap(pt) {
    if (st.mode === 'placeShape') return;
    if (st.pendingPaste && st.mode === 'edit') return pasteZoneAt(pt);
    if (st.pendingShape && (st.mode === 'drawBorder' || st.mode === 'drawZone')) return placeShapeAt(st.pendingShape, pt);
    if (st.mode === 'drawBorder' || st.mode === 'drawZone') {
      if (st.draft.length >= 3 && dpx(st.draft[0], pt) < 16) return finishDraft();
      st.draft.push({ x: pt.x, y: pt.y });
      return update();
    }
    const z = topZoneAt(pt);
    if (st.mode === 'view') {
      if (z) zoneDialog(border, z, update, false);
    } else if (st.mode === 'edit') {
      st.selVertex = -1;
      st.sel = z ? { kind: 'zone', id: z.id } : { kind: 'border' };
      update();
    }
  }

  new ResizeObserver(() => render()).observe(svg);
  requestAnimationFrame(() => { fit(); update(); });
  document.fonts.ready.then(() => { if (svg.isConnected) render(); });
}

async function deleteBorder(border) {
  if (await ask(`Delete “${border.name}” and everything in it?`)) {
    data.borders = data.borders.filter(b => b !== border);
    save(); closeDialog(); showList();
  }
}

function borderMenu(border) {
  openDialog(`<h2>${esc(border.name)}</h2>
    <div class="row" style="flex-direction:column;align-items:stretch;gap:8px">
      <button class="btn alt" id="m-rename">Rename</button>
      <button class="btn alt" id="m-photo">Photos</button>
      <button class="btn alt" id="m-3d">3D view</button>
      <button class="btn alt" id="m-cal">Colour calendar</button>
      <button class="btn danger" id="m-del">Delete border</button>
      <button class="btn alt" id="m-close">Close</button>
    </div>`,
  d => {
    d.querySelector('#m-close').onclick = closeDialog;
    d.querySelector('#m-rename').onclick = () => {
      openDialog(`<h2>Rename border</h2><input type="text" id="rn-name" value="${esc(border.name)}">
        <div class="dlg-btns"><button class="btn alt" id="rn-cancel">Cancel</button><button class="btn" id="rn-ok">Save</button></div>`,
      r => {
        r.querySelector('#rn-cancel').onclick = closeDialog;
        r.querySelector('#rn-ok').onclick = () => {
          const n = r.querySelector('#rn-name').value.trim();
          if (n) { border.name = n; save(); closeDialog(); openEditor(border.id); }
        };
      });
    };
    d.querySelector('#m-photo').onclick = () => photoDialog(border);
    d.querySelector('#m-3d').onclick = () => {
      closeDialog();
      open3D({ border, plantsOf: z => z.plants.map(e => ({ ...rp(e), count: e.count })) });
    };
    d.querySelector('#m-cal').onclick = () => calendarDialog([border]);
    d.querySelector('#m-del').onclick = () => deleteBorder(border);
  });
}

function photoGallery(owner) {
  const photos = [...(owner.photos || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const legacy = owner.photo ? [{ id: 'legacy', image: owner.photo, date: '' }] : [];
  return `<section class="photo-gallery"><h3>Photos</h3>
    <div class="photo-grid">${[...photos, ...legacy].map((photo, index) => `
      <button type="button" class="photo-view" data-photo-id="${esc(photo.id)}" aria-label="View photo ${index + 1} of ${esc(owner.name)}"><img src="${esc(photo.image)}" alt=""></button>`).join('')}
      <button type="button" class="photo-add" id="ph-camera-button" aria-label="Take a photo" title="Take a photo">${ICONS.camera}</button>
      <button type="button" class="photo-add" id="ph-file-button" aria-label="Choose a photo" title="Choose a photo">${ICONS.image}</button>
    </div>
    <input type="file" accept="image/*" capture="environment" id="ph-camera" hidden>
    <input type="file" accept="image/*" id="ph-file" hidden>
  </section>`;
}

function mountPhotoGallery(d, owner, redraw) {
  d.querySelectorAll('.photo-view').forEach(button => {
    button.onclick = () => {
      const viewer = document.createElement('dialog');
      viewer.className = 'photo-viewer';
      const image = button.querySelector('img').cloneNode();
      const close = document.createElement('button');
      close.className = 'btn alt';
      close.textContent = 'Close';
      close.onclick = () => viewer.close();
      const remove = document.createElement('button');
      remove.className = 'btn danger';
      remove.textContent = 'Remove photo';
      remove.onclick = async () => {
        if (!await ask('Remove this photo?')) return;
        if (!button.isConnected || !dlg.open || !viewer.open || ![...data.plants, ...data.borders].includes(owner)) return;
        if (button.dataset.photoId === 'legacy') owner.photo = null;
        else owner.photos = (owner.photos || []).filter(photo => photo.id !== button.dataset.photoId);
        save(); viewer.close(); redraw();
      };
      const actions = document.createElement('div');
      actions.className = 'dlg-btns';
      actions.append(remove, close);
      viewer.onclose = () => viewer.remove();
      viewer.append(image, actions);
      document.body.append(viewer);
      viewer.showModal();
    };
  });
  const addPhoto = image => {
    if (!d.isConnected || !dlg.open || ![...data.plants, ...data.borders].includes(owner)) return;
    const now = new Date();
    const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    (owner.photos ??= []).unshift({ id: uid(), date, image });
    save(); redraw();
  };
  // Live camera works in browsers and installed PWAs; the capture input is the fallback.
  d.querySelector('#ph-camera-button').onclick = () => {
    if (!navigator.mediaDevices?.getUserMedia) return d.querySelector('#ph-camera').click();
    openCameraViewer(addPhoto, () => d.querySelector('#ph-camera').click());
  };
  d.querySelector('#ph-file-button').onclick = () => d.querySelector('#ph-file').click();
  d.querySelectorAll('#ph-camera, #ph-file').forEach(input => { input.onchange = async event => {
    const file = event.target.files[0];
    if (!file) return;
    event.target.disabled = true;
    try {
      addPhoto(await downscale(file, 1600));
    } catch (error) {
      notify('Could not add photo: ' + (error.message || 'The image could not be opened.'));
      event.target.disabled = false;
      event.target.value = '';
    }
  }; });
}

async function openCameraViewer(onPhoto, fallback) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch (error) {
    if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') notify('Camera access was denied. Allow camera access in your browser settings, or choose a photo instead.');
    else fallback();
    return;
  }
  const viewer = document.createElement('dialog');
  viewer.className = 'photo-viewer camera-viewer';
  const video = document.createElement('video');
  video.autoplay = true; video.muted = true; video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.srcObject = stream;
  const snap = document.createElement('button');
  snap.className = 'btn'; snap.textContent = 'Take photo'; snap.disabled = true;
  const cancel = document.createElement('button');
  cancel.className = 'btn alt'; cancel.textContent = 'Cancel';
  const actions = document.createElement('div');
  actions.className = 'dlg-btns';
  actions.append(cancel, snap);
  video.onloadedmetadata = () => { snap.disabled = false; };
  cancel.onclick = () => viewer.close();
  snap.onclick = () => {
    const max = 1600;
    const s = Math.min(1, max / Math.max(video.videoWidth, video.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(video.videoWidth * s)); c.height = Math.max(1, Math.round(video.videoHeight * s));
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    const image = c.toDataURL('image/jpeg', 0.8);
    viewer.close();
    onPhoto(image);
  };
  viewer.onclose = () => { stream.getTracks().forEach(t => t.stop()); viewer.remove(); };
  viewer.append(video, actions);
  document.body.append(viewer);
  viewer.showModal();
}

function photoDialog(border) {
  const draw = () => openDialog(`<h2>${esc(border.name)}</h2>${photoGallery(border)}
    <div class="dlg-btns"><button class="btn alt" id="ph-close">Close</button></div>`,
  d => {
    d.querySelector('#ph-close').onclick = closeDialog;
    mountPhotoGallery(d, border, draw);
  });
  draw();
}

function downscale(file, max) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * s)); c.height = Math.max(1, Math.round(img.height * s));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.8));
      } catch (error) { reject(error); }
      finally { URL.revokeObjectURL(img.src); }
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); reject(new Error('The image could not be opened.')); };
    img.src = URL.createObjectURL(file);
  });
}

// ---------- zone / plants popup ----------
function zoneDialog(border, zone, onClose, isNew) {
  const today = new Date().toISOString().slice(0, 10);
  const newEntry = () => ({ id: uid(), plantId: '', planted: today, note: '', count: 0 });
  const plantHtml = e => {
    const p = data.plants.find(x => x.id === e.plantId);
    return `
    <div class="plant" data-id="${esc(e.id)}">
      <label>Plant</label><input type="hidden" class="p-plant" value="${esc(e.plantId)}">
      <details class="plant-picker"><summary>${p ? esc(p.name) : 'Choose a plant…'}</summary>
        <div class="plant-picker-panel">
          <input type="text" class="plant-search" placeholder="Search plants…" aria-label="Search plants" autocomplete="off">
          <div class="plant-results"></div>
          <button type="button" class="plant-create">＋ Create new plant…</button>
        </div>
      </details>
      ${p ? `<div class="muted" style="margin-top:4px"><span class="dot" style="background:${esc(p.color)}"></span>${esc(plantSummary(p))}</div>` : ''}
      <div class="row"><div class="grow"><label>Amount planted</label><div class="stepper"><button type="button" class="st-minus" aria-label="Fewer">−</button><input type="number" inputmode="numeric" min="0" step="1" class="p-count" value="${e.count ? esc(e.count) : ''}" placeholder="0"><button type="button" class="st-plus" aria-label="More">+</button></div></div>
      <div class="grow"><label>Planted on</label><input type="date" class="p-date" value="${esc(e.planted)}"></div></div>
      <label>Note (optional)</label><input type="text" class="p-note" value="${esc(e.note)}">
      <div class="dlg-btns" style="margin-top:6px">${p ? '<button class="btn alt p-edit">Edit plant</button>' : ''}<button class="btn danger p-del">Remove</button></div>
    </div>`;
  };
  const work = zone.plants.map(e => ({ ...e }));
  if (!work.length) work.push(newEntry());

  const readAll = d => [...d.querySelectorAll('.plant')].map(el => ({
    id: el.dataset.id,
    plantId: el.querySelector('.p-plant').value,
    planted: el.querySelector('.p-date').value,
    count: Math.max(0, Math.floor(+el.querySelector('.p-count').value) || 0),
    note: el.querySelector('.p-note').value.trim(),
  }));

  const meta = { light: zone.light, water: zone.water };

  function draw(plants) {
    openDialog(`<div class="sheet-grab"></div><h2>${isNew ? 'New zone' : 'Zone details'}</h2>
      <div class="muted">${m2(polygonArea(zone.points) / 100)} m²</div>
      <label>Light</label><select id="z-light" class="seg">${opts(SUN, meta.light)}</select>
      <label>Water needs</label><select id="z-water" class="seg">${opts(ZONE_WATER, meta.water)}</select>
      <h3 class="sec-title">Plants in this zone</h3>
      <div id="plants">${plants.map(plantHtml).join('')}</div>
      <button class="btn alt" id="z-add">+ Add plant</button>
      <div class="dlg-btns"><button class="btn danger" id="z-del">Delete zone</button><button class="btn alt" id="z-cancel">${isNew ? 'Skip' : 'Cancel'}</button><button class="btn" id="z-save">Save</button></div>`,
    d => {
      // keep the zone fields when the dialog is redrawn (add/copy/create plant)
      for (const [id, key] of [['#z-light', 'light'], ['#z-water', 'water']]) {
        d.querySelector(id).addEventListener('input', e => { meta[key] = e.target.value; });
      }
      d.querySelector('#z-add').onclick = () => { const cur = readAll(d); cur.push(newEntry()); draw(cur); };
      d.querySelectorAll('.plant-picker').forEach(picker => {
        const search = picker.querySelector('.plant-search'), results = picker.querySelector('.plant-results');
        const showResults = () => {
          const query = search.value.trim().toLocaleLowerCase();
          const matches = data.plants.filter(p => p.name.toLocaleLowerCase().includes(query)).sort(byName);
          results.innerHTML = matches.length ? matches.map(p => `<button type="button" class="plant-result" data-plant-id="${esc(p.id)}"><span class="dot" style="background:${esc(p.color)}"></span>${esc(p.name)}</button>`).join('') : '<p class="muted">No plants found.</p>';
        };
        search.oninput = showResults;
        picker.ontoggle = () => { if (picker.open) search.focus(); };
        results.onclick = event => {
          const button = event.target.closest('[data-plant-id]');
          if (!button) return;
          picker.closest('.plant').querySelector('.p-plant').value = button.dataset.plantId;
          draw(readAll(d));
        };
        picker.querySelector('.plant-create').onclick = () => {
          const cur = readAll(d), id = picker.closest('.plant').dataset.id;
          plantDialog(null, np => { cur.find(e => e.id === id).plantId = np.id; draw(cur); }, () => draw(cur));
        };
        showResults();
      });
      d.querySelectorAll('.p-edit').forEach(bt => bt.onclick = () => {
        const cur = readAll(d);
        const entry = cur.find(e => e.id === bt.closest('.plant').dataset.id);
        plantDialog(data.plants.find(p => p.id === entry.plantId), () => draw(cur), () => draw(cur));
      });
      d.querySelectorAll('.p-del').forEach(bt => bt.onclick = () => {
        const id = bt.closest('.plant').dataset.id;
        draw(readAll(d).filter(e => e.id !== id));
      });
      d.querySelector('#z-cancel').onclick = () => { closeDialog(); onClose?.(); };
      d.querySelector('#z-del').onclick = async () => {
        if (await ask('Delete this zone?')) { border.zones = border.zones.filter(z => z !== zone); save(); closeDialog(); onClose?.(); }
      };
      d.querySelector('#z-save').onclick = () => {
        zone.light = d.querySelector('#z-light').value;
        zone.water = d.querySelector('#z-water').value;
        zone.plants = readAll(d).filter(e => e.plantId);
        save(); closeDialog(); onClose?.();
      };
    });
  }
  draw(work);
}

const monthOptions = sel => '<option value="0">—</option>' + MONTHS.map((m, i) => `<option value="${i + 1}"${sel === i + 1 ? ' selected' : ''}>${m}</option>`).join('');

function plantSummary(p) {
  return [
    PLANT_TYPES.find(([k]) => k === p.type)?.[1] ?? 'type not set',
    p.bloomFrom && p.bloomTo ? `blooms ${MONTHS[p.bloomFrom - 1]}–${MONTHS[p.bloomTo - 1]}` : '',
    p.water && 'water: ' + label(WATER, p.water),
    p.sun && label(SUN, p.sun),
    p.height && (p.height >= 100 ? `${(p.height / 100).toFixed(p.height % 100 ? 1 : 0)} m tall` : `${p.height} cm tall`),
  ].filter(Boolean).join(' · ') || 'No details yet';
}

function plantDetails(plant) {
  const range = (from, to) => from && to ? `${MONTHS[from - 1]} – ${MONTHS[to - 1]}` : 'Not set';
  const fields = [
    ['Type', PLANT_TYPES.find(([key]) => key === plant.type)?.[1] || 'Not set'],
    ['Bloom months', range(plant.bloomFrom, plant.bloomTo)],
    ['Foliage months', range(plant.foliageFrom, plant.foliageTo)],
    ['Bloom colour', plant.color || 'Not set'],
    ['Water', label(WATER, plant.water) || 'Not set'],
    ['Sun / shade', label(SUN, plant.sun) || 'Not set'],
    ['Height', plant.height ? `${plant.height} cm` : 'Not set'],
    ['Planting distance', plant.plantingDistance ? `${plant.plantingDistance} cm` : 'Not set'],
    ...(plant.type === 'tuber' ? [['Planting depth', plant.plantingDepth ? `${plant.plantingDepth} cm` : 'Not set']] : []),
    ['Notes', plant.notes || 'Not set'],
  ];
  const draw = () => openDialog(`<h2>${esc(plant.name)}</h2>
    <dl class="plant-details">${fields.map(([name, value]) => `<div><dt>${esc(name)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
    ${photoGallery(plant)}
    <div class="dlg-btns"><button class="btn alt" id="pd-close">Close</button><button class="btn" id="pd-edit">Edit plant</button></div>`,
  d => {
    d.querySelector('#pd-close').onclick = () => { closeDialog(); showPlants(); };
    d.querySelector('#pd-edit').onclick = () => plantDialog(plant, updated => updated ? plantDetails(updated) : showPlants(), () => plantDetails(plant), true);
    mountPhotoGallery(d, plant, draw);
  });
  draw();
}

// Create (plant = null) or edit a library plant. Calls onDone(plant) after saving; closes itself first.
function plantDialog(plant, onDone, onCancel, canDelete = false) {
  const p = plant ?? { id: uid(), name: '', color: '#e8a2c1', bloomFrom: 0, bloomTo: 0, foliageFrom: 0, foliageTo: 0, water: '', sun: '', notes: '', type: '' };
  openDialog(`<h2>${plant ? 'Edit plant' : 'New plant'}</h2>
    ${plant ? '<p class="shared-note">Changes apply to every zone that uses this plant.</p>' : ''}
    <label>Name</label>
    <div class="row"><input type="text" id="pl-name" class="grow" value="${esc(p.name)}" placeholder="e.g. Tulip ‘Queen of Night’">
    <button class="btn alt" type="button" id="pl-autofill">✨ Autofill with AI</button></div>
    <p class="muted autofill-msg" id="pl-autofill-msg" hidden></p>
    <label>Type (required)</label><select id="pl-type" class="seg" data-clear="0"><option value="">Choose a type…</option>${PLANT_TYPES.map(([k, l]) => `<option value="${k}"${p.type === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
    <label>Bloom months</label>
    <div class="months" id="pl-months"></div><p class="muted" id="pl-months-hint"></p><button class="clear-months" type="button" id="pl-months-clear">Clear bloom months</button>
    <select id="pl-from" class="seg-src">${monthOptions(p.bloomFrom)}</select><select id="pl-to" class="seg-src">${monthOptions(p.bloomTo)}</select>
    <label>Foliage months</label>
    <div class="months" id="foliage-months"></div><p class="muted" id="foliage-months-hint"></p><button class="clear-months" type="button" id="foliage-months-clear">Clear foliage months</button>
    <select id="foliage-from" class="seg-src">${monthOptions(p.foliageFrom)}</select><select id="foliage-to" class="seg-src">${monthOptions(p.foliageTo)}</select>
    <label>Bloom colour</label>
    <div class="swatch-row"><div class="swatches" id="pl-swatches"></div><input type="color" id="pl-color" value="${esc(p.color)}" aria-label="Custom colour"></div>
    <div class="row two"><div class="grow"><label>Water</label><select id="pl-water" class="seg">${opts(WATER, p.water)}</select></div>
    <div class="grow"><label>Sun / shade</label><select id="pl-sun" class="seg">${opts(SUN, p.sun)}</select></div></div>
    <label>Height (cm)</label><input type="number" id="pl-height" min="0" max="3000" step="1" inputmode="numeric" value="${p.height || ''}" placeholder="e.g. 60">
    <label>Planting distance (cm)</label><input type="number" id="pl-distance" min="0" max="3000" step="1" inputmode="numeric" value="${p.plantingDistance || ''}" placeholder="Distance between plants">
    <div id="pl-depth-row"><label>Planting depth (cm)</label><input type="number" id="pl-depth" min="0" max="3000" step="1" inputmode="numeric" value="${p.plantingDepth || ''}" placeholder="Depth for tubers"></div>
    <label>Notes</label><textarea id="pl-notes" rows="2">${esc(p.notes)}</textarea>
    <div class="dlg-btns">${plant && canDelete ? '<button class="btn danger" id="pl-del">Delete</button>' : ''}<button class="btn alt" id="pl-cancel">Cancel</button><button class="btn" id="pl-save">Save</button></div>`,
  d => {
    d.querySelector('#pl-cancel').onclick = () => { closeDialog(); onCancel?.(); };
    const updateDepth = () => { d.querySelector('#pl-depth-row').hidden = d.querySelector('#pl-type').value !== 'tuber'; };
    d.querySelector('#pl-type').addEventListener('change', updateDepth);
    updateDepth();
    const msg = d.querySelector('#pl-autofill-msg');
    const showMsg = text => { msg.textContent = text; msg.hidden = !text; };
    d.querySelector('#pl-autofill').onclick = async e => {
      const btn = e.currentTarget;
      const name = d.querySelector('#pl-name').value.trim();
      if (name.length < 2) { showMsg('Type the plant name first.'); return; }
      if (!cloudUser) { showMsg('Sign in on the Account tab to use autofill.'); return; }
      btn.disabled = true;
      showMsg('Looking up plant details…');
      try {
        const r = await cloud.autofillPlant(name);
        if (!btn.isConnected || !dlg.open) return;
        if (d.querySelector('#pl-name').value.trim() !== name) { showMsg('The plant name changed. Run autofill again.'); return; }
        if (!r.found) { showMsg('Plant not recognised. Check the spelling or try the Latin name.'); return; }
        const set = (id, value) => {
          const el = d.querySelector(id);
          if (value === '' || value === 0 || value == null) return;
          el.value = value;
          el.classList.add('autofilled');
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        set('#pl-from', r.bloomFrom);
        set('#pl-to', r.bloomTo);
        set('#foliage-from', r.foliageFrom);
        set('#foliage-to', r.foliageTo);
        set('#pl-color', r.color);
        set('#pl-water', r.water);
        set('#pl-sun', r.sun);
        set('#pl-height', r.height);
        set('#pl-distance', r.plantingDistance);
        set('#pl-depth', r.plantingDepth);
        if (r.notes && !d.querySelector('#pl-notes').value.trim()) set('#pl-notes', r.notes);
        showMsg('Filled in by AI. Please check the highlighted fields before saving.' +
          (!('plantingDistance' in r) || !('plantingDepth' in r) ? ' Update the plant-autofill function to fill planting distance and depth.' : ''));
      } catch (error) {
        if (btn.isConnected && dlg.open) showMsg(error.message);
      } finally {
        btn.disabled = false;
      }
    };
    d.querySelector('#pl-del')?.addEventListener('click', async () => {
      const uses = data.borders.flatMap(b => b.zones).filter(z => z.plants.some(e => e.plantId === p.id)).length;
      if (!await ask(uses ? `“${p.name}” is planted in ${uses} zone(s). Delete it from the library and from those zones?` : `Delete “${p.name}”?`)) return;
      data.plants = data.plants.filter(x => x.id !== p.id);
      data.borders.forEach(b => b.zones.forEach(z => { z.plants = z.plants.filter(e => e.plantId !== p.id); }));
      save(); closeDialog(); onDone(null);
    });
    d.querySelector('#pl-save').onclick = () => {
      const name = d.querySelector('#pl-name').value.trim();
      if (!name) { notify('Please enter a name.'); return; }
      const type = d.querySelector('#pl-type').value;
      if (!type) { notify('Please choose a type: Tuber, Plant or Bush / Tree.'); return; }
      for (const [id, name] of [['#pl-distance', 'Planting distance'], ...(type === 'tuber' ? [['#pl-depth', 'Planting depth']] : [])]) {
        const input = d.querySelector(id);
        if (!input.validity.valid) { notify(`${name} must be a whole number between 0 and 3000 cm.`); return; }
      }
      Object.assign(p, {
        name,
        type,
        color: d.querySelector('#pl-color').value,
        bloomFrom: +d.querySelector('#pl-from').value,
        bloomTo: +d.querySelector('#pl-to').value,
        foliageFrom: +d.querySelector('#foliage-from').value,
        foliageTo: +d.querySelector('#foliage-to').value,
        water: d.querySelector('#pl-water').value,
        sun: d.querySelector('#pl-sun').value,
        height: Math.max(0, Math.round(+d.querySelector('#pl-height').value || 0)),
        plantingDistance: Math.max(0, Math.round(+d.querySelector('#pl-distance').value || 0)),
        plantingDepth: type === 'tuber' ? Math.max(0, Math.round(+d.querySelector('#pl-depth').value || 0)) : (p.plantingDepth || 0),
        notes: d.querySelector('#pl-notes').value.trim(),
      });
      if (!plant) data.plants.push(p);
      save(); closeDialog(); onDone(p);
    };
  });
}

const WATER = [['', '—'], ['low', 'Low (dry)'], ['medium', 'Medium'], ['high', 'High (moist)']];
const ZONE_WATER = [['', '—'], ['few', 'Few'], ['normal', 'Normal'], ['lots', 'Lots']];
const SUN = [['', '—'], ['sun', 'Full sun'], ['partial', 'Partial shade'], ['shade', 'Full shade']];
const opts = (list, sel) => list.map(([v, l]) => `<option value="${v}"${(sel || '') === v ? ' selected' : ''}>${l}</option>`).join('');
const label = (list, v) => list.find(([k]) => k === v)?.[1];

// ---------- colour calendar ----------
function inMonths(from, to, month) {
  if (!from || !to) return false;
  return from <= to ? month >= from && month <= to : month >= from || month <= to;
}
const blooms = (p, month) => inMonths(p.bloomFrom, p.bloomTo, month);
const hasFoliage = (p, month) => inMonths(p.foliageFrom, p.foliageTo, month);
const calendarColor = (p, month) => blooms(p, month) ? p.color : hasFoliage(p, month) ? '#4f8a50' : '';

function calendarDialog(borders) {
  const plants = [...new Map(borders.flatMap(b => b.zones.flatMap(z => z.plants.map(rp))).map(p => [p.plantId, p])).values()];
  const cells = MONTHS.map((m, i) => {
    const list = plants.filter(p => calendarColor(p, i + 1));
    const dots = [...new Set(list.map(p => calendarColor(p, i + 1)))].map(c => `<span class="dot" style="background:${esc(c)}"></span>`).join('');
    const names = list.map(p => `<small>${esc(p.name)}</small>`).join('');
    return `<div class="m"><b>${m}</b>${dots || '<small>—</small>'}${names}</div>`;
  }).join('');
  openDialog(`<h2>Colour calendar</h2>
    <p class="muted">Flower colours indicate bloom; green indicates foliage without bloom.</p>
    <div class="cal">${cells}</div>
    <div class="dlg-btns"><button class="btn alt" id="c-close">Close</button></div>`,
  d => { d.querySelector('#c-close').onclick = closeDialog; });
}

// ---------- plants overview ----------
let plantsTab = 'library';
function showPlants(tab = plantsTab) {
  plantsTab = tab;
  setNav('plants');
  setHeader('Plants', { actions: [{ label: '+ Add plant', onClick: () => plantDialog(null, () => showPlants()) }] });
  main.innerHTML = '<div class="pad page"><div class="seg tabs" id="pl-tabs"><button type="button" data-t="library">Library</button><button type="button" data-t="calendar">Bloom calendar</button></div><div id="pl-body"></div></div>';
  $('pl-tabs').querySelectorAll('button').forEach(b => {
    b.classList.toggle('on', b.dataset.t === tab);
    b.onclick = () => showPlants(b.dataset.t);
  });
  if (tab === 'calendar') return drawBloomCalendar($('pl-body'));
  drawPlantLibrary($('pl-body'));
}

function drawBloomCalendar(root) {
  const now = new Date().getMonth() + 1;
  const withMonths = [...data.plants].filter(p => (p.bloomFrom && p.bloomTo) || (p.foliageFrom && p.foliageTo)).sort(byName);
  const none = data.plants.filter(p => !(p.bloomFrom && p.bloomTo) && !(p.foliageFrom && p.foliageTo));
  const nowList = withMonths.filter(p => blooms(p, now));
  if (!data.plants.length) { root.innerHTML = '<p class="muted" style="margin-top:14px">No plants yet. Add plants with their bloom months to see the colour calendar.</p>'; return; }
  const full = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const head = MONTHS.map((m, i) => `<span class="cal-m${i + 1 === now ? ' now' : ''}">${m[0]}</span>`).join('');
  const rows = withMonths.map(p => `<div class="cal-row"><span class="cal-name">${esc(p.name)}</span>${MONTHS.map((m, i) => {
    const month = i + 1, color = calendarColor(p, month), state = blooms(p, month) ? 'In bloom' : hasFoliage(p, month) ? 'Foliage' : 'No foliage or bloom recorded';
    return `<span class="cal-cell${color ? ' on' : ''}" style="${color ? `background:${esc(color)}` : ''}" title="${esc(p.name)} · ${m} · ${state}" aria-label="${esc(p.name)} · ${m} · ${state}"></span>`;
  }).join('')}</div>`).join('');
  root.innerHTML = `<div class="bloom-now"><span class="bn-icon">${ICONS.tag}</span><div><b>In bloom in ${full[now - 1]}</b><small>${nowList.length} of ${data.plants.length} plants${nowList.length ? ' · ' + nowList.slice(0, 3).map(p => esc(p.name)).join(', ') + (nowList.length > 3 ? '…' : '') : ''}</small></div></div>
    <div class="cal-grid"><div class="cal-row cal-head"><span class="cal-name"></span>${head}</div>${rows}</div>
    <p class="muted">Flower colours indicate bloom; green indicates foliage without bloom. Blank cells have no recorded bloom or foliage.${none.length ? ` Not shown (no months set): ${none.map(p => esc(p.name)).join(', ')}.` : ''}</p>`;
}

function drawPlantLibrary(root) {
  root.innerHTML = `<input type="text" id="q" class="search" placeholder="Search ${data.plants.length || ''} plants…"><div class="type-filter chips" id="pl-types"></div><div id="res" class="card-grid" style="margin-top:12px"></div>`;
  let typeSel = '';
  const chipBox = $('pl-types');
  for (const [k, l] of [['', 'All'], ...PLANT_TYPES]) {
    const c = document.createElement('button');
    c.type = 'button'; c.className = 'type-chip' + (k === typeSel ? ' on' : ''); c.textContent = l;
    c.onclick = () => { typeSel = k; chipBox.querySelectorAll('.type-chip').forEach(x => x.classList.toggle('on', x === c)); draw(); };
    chipBox.append(c);
  }
  const draw = () => {
    const q = $('q').value.trim().toLowerCase();
    const rows = data.plants.filter(p => (!q || p.name.toLowerCase().includes(q)) && (!typeSel || p.type === typeSel)).sort(byName);
    $('res').innerHTML = rows.length ? '' : `<p class="muted">${data.plants.length ? 'No plants found.' : 'No plants yet. Tap “+ Add plant” to add your first plant, or use Autofill to fill in details with AI.'}</p>`;
    for (const p of rows) {
      const places = data.borders.flatMap(b => b.zones.flatMap(z => z.plants.filter(e => e.plantId === p.id)
        .map(e => `${b.name} – ${zonePlantNames(z.plants) || 'Empty zone'}${e.planted ? ' (planted ' + e.planted + ')' : ''}`)));
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'card click plant-card';
      c.innerHTML = `<span class="swatch" style="background:${esc(p.color)}"></span><div class="plant-info"><b>${esc(p.name)}</b>
        <div class="muted">${esc(plantSummary(p))}</div>
        <div class="muted" style="margin-top:4px">${places.length ? 'Planted in:<br>' + places.map(esc).join('<br>') : 'Not planted yet'}</div></div>`;
      c.onclick = () => plantDetails(p);
      $('res').append(c);
    }
  };
  $('q').oninput = draw;
  draw();
}

// ---------- backup and cloud sync ----------
const isEmptyData = d => !d.borders?.length && !d.plants?.length && !d.gardens?.length && !d.garden;

function refreshView() {
  if (!currentNav && currentEditorId) return borderPlantListOpen ? showBorderPlants(currentEditorId) : openEditor(currentEditorId);
  ({ list: showList, garden: showGarden, plants: () => showPlants(), settings: showSettings })[currentNav]?.();
}

// Replaces local data with the cloud copy and links this device to that revision.
async function applyRemote(remote, token, generation = dataGeneration) {
  if (!Array.isArray(remote.data?.borders)) throw new Error('The cloud copy is not a valid Border Planner backup.');
  const next = JSON.parse(JSON.stringify(remote.data));
  const migrated = migrate(next);
  let revision = remote.revision;
  if (migrated) {
    const saved = await cloud.saveUserData(next, revision, token);
    if (!saved) return false;
    revision = saved.revision;
  }
  if (generation !== dataGeneration || savePending) return false;
  await saveData(next);
  if (generation !== dataGeneration || savePending) {
    await saveData(data);
    return false;
  }
  data = next;
  cloudRevision = revision;
  cloud.linkAccount(cloudUser.id, cloudRevision);
  cloud.clearAccountDirty(cloudUser.id);
  return true;
}

async function uploadData(expectedRevision, token) {
  const snapshot = JSON.parse(JSON.stringify(data));
  const saved = await cloud.saveUserData(snapshot, expectedRevision, token);
  if (!saved) return false;
  cloudRevision = saved.revision;
  cloud.linkAccount(cloudUser.id, cloudRevision);
  if (canonicalJSON(data) === canonicalJSON(snapshot)) cloud.clearAccountDirty(cloudUser.id);
  else cloud.markAccountDirty(cloudUser.id);
  return true;
}

let reconciling = false;

// The cloud copy wins conflicts; preserve the device copy before replacing it.
async function inspectCloudAccount({ silent = false } = {}) {
  if (!cloudUser || reconciling || cloudSaveInProgress) return;
  reconciling = true;
  if (!silent) updateCloudStatus('Syncing…');
  try {
    const token = await cloud.getAccessToken();
    const remote = await cloud.getUserData(cloudUser.id, token);
    const link = cloud.getLinkedAccount();
    const linked = link?.userId === cloudUser.id;
    const dirty = cloud.getDirtyAccount() === cloudUser.id;
    const same = remote && canonicalJSON(data) === canonicalJSON(remote.data);
    cloudRevision = linked ? link.revision : null;
    cloudChoice = null;
    cloudConflict = false;

    const synced = () => updateCloudStatus(`Synced · revision ${cloudRevision}`);
    const download = async preserve => {
      cloudConflict = true;
      if (savePending) {
        updateCloudStatus('Waiting for local changes to finish saving before loading cloud data.');
        return;
      }
      const generation = dataGeneration;
      if (preserve) await saveRecovery(cloudUser.id, JSON.parse(JSON.stringify(data)));
      if (savePending) {
        updateCloudStatus('Local data changed during sync. Try syncing again.');
        return;
      }
      if (!await applyRemote(remote, token, generation)) throw new Error('Data changed during sync. Try syncing again.');
      cloudConflict = false;
      if (preserve) updateCloudStatus(`Cloud data loaded · revision ${cloudRevision}. A local recovery copy was preserved on this device.`);
      else synced();
      refreshView();
    };
    const upload = async expected => {
      if (!await uploadData(expected, token)) throw new Error('The cloud copy changed. Try again.');
      synced();
    };
    if (!remote) {
      cloudConflict = true;
      cloudChoice = { remote: null };
      updateCloudStatus('No cloud garden exists for this account. Start empty or deliberately import this device.');
    } else if (linked && remote.revision === link.revision) {
      if (dirty) {
        if (savePending) return;
        cloud.markAccountDirty(cloudUser.id);
        await upload(remote.revision);
      } else if (!same) await download(!isEmptyData(data));
      else synced();
    } else if (linked) {
      await download(!same && !isEmptyData(data));
    } else if (same) {
      cloud.linkAccount(cloudUser.id, remote.revision);
      cloudRevision = remote.revision;
      synced();
    } else {
      await download(!isEmptyData(data));
    }
    if (!silent || cloudChoice) renderCloudSettings();
  } catch (error) {
    updateCloudStatus(`Saved on this device. Could not sync: ${error.message}`);
  } finally {
    reconciling = false;
    if (!cloudConflict && cloudUser && cloud.getDirtyAccount() === cloudUser.id) queueCloudSave();
  }
}

async function uploadLocalCopy() {
  if (!cloudUser || !cloudChoice || cloudChoice.remote) return;
  if (!await ask('Import this device’s garden as the new cloud garden?', 'Import to cloud')) return;
  try {
    const token = await cloud.getAccessToken();
    const snapshot = JSON.parse(JSON.stringify(data));
    const saved = await cloud.saveUserData(snapshot, null, token);
    if (!saved) {
      cloudConflict = true;
      updateCloudStatus('The cloud copy changed while syncing. Check again before choosing a copy.');
      await inspectCloudAccount();
      return;
    }
    cloudRevision = saved.revision;
    cloud.linkAccount(cloudUser.id, cloudRevision);
    if (canonicalJSON(data) === canonicalJSON(snapshot)) cloud.clearAccountDirty(cloudUser.id);
    else cloud.markAccountDirty(cloudUser.id);
    cloudChoice = null;
    cloudConflict = false;
    if (cloud.getDirtyAccount() === cloudUser.id) queueCloudSave();
    updateCloudStatus(`Synced just now · revision ${cloudRevision}`);
    renderCloudSettings();
  } catch (error) {
    updateCloudStatus(`Could not upload this device’s data: ${error.message}`);
    renderCloudSettings();
  }
}

async function startEmptyCloud() {
  if (!cloudUser || !cloudChoice || cloudChoice.remote) return;
  if (!await ask('Start an empty cloud garden? This device’s existing garden will be preserved as a local recovery copy.', 'Start empty')) return;
  try {
    if (savePending) { notify('Wait for local changes to finish saving, then try again.'); return; }
    const token = await cloud.getAccessToken();
    const next = { ...emptyData(), gardens: [] };
    const saved = await cloud.saveUserData(next, null, token);
    if (!saved) {
      updateCloudStatus('Cloud data was created on another device. Loading it instead.');
      await inspectCloudAccount();
      return;
    }
    cloud.clearAccountLink();
    await inspectCloudAccount();
  } catch (error) {
    updateCloudStatus(`Could not start an empty cloud garden: ${error.message}`);
    renderCloudSettings();
  }
}

function renderCloudSettings() {
  const root = $('cloud-sync-panel');
  if (!root) return;
  if (cloudUser) {
    root.innerHTML = `<div class="profile"><span class="avatar">${esc((cloudUser.email || 'A')[0].toUpperCase())}</span><div><b>${esc(cloudUser.email || 'your account')}</b><small>Signed in</small></div></div>
      <p class="muted cloud-sync-status" id="cloud-sync-status">${esc(cloudStatus)}</p>
      <div class="row">
        <button class="btn" type="button" id="cloud-check">Sync now</button>
        <button class="btn alt" type="button" id="cloud-sign-out">Sign out</button>
      </div>
      ${cloudChoice ? `<div class="cloud-sync-choice">
        <p>There is no cloud garden yet. Choose how to start.</p>
        <button class="btn" type="button" id="cloud-start-empty">Start empty</button>
        <button class="btn alt" type="button" id="cloud-upload-copy">Import this device to new cloud garden</button>
      </div>` : ''}
      <label for="cloud-recovery-list">Preserved local copies</label>
      <select id="cloud-recovery-list"><option value="">Loading…</option></select>
      <button class="btn alt" type="button" id="cloud-recovery">Export selected local copy</button>
      <p class="muted">Changes sync to your account automatically, and you stay signed in on this device. Garden data is private to this account.</p>`;
    $('cloud-check').onclick = inspectCloudAccount;
    $('cloud-sign-out').onclick = async () => {
      try {
        await cloud.signOut();
        cloudUser = null;
        cloudRevision = null;
        cloudChoice = null;
        cloudConflict = false;
        updateCloudStatus('Signed out. Your data remains saved on this device.');
        renderCloudSettings();
      } catch (error) {
        notify(`Could not sign out: ${error.message}`);
      }
    };
    $('cloud-start-empty')?.addEventListener('click', startEmptyCloud);
    const uploadButton = $('cloud-upload-copy');
    if (uploadButton) uploadButton.onclick = uploadLocalCopy;
    const recoveryList = $('cloud-recovery-list');
    let recoveries = [];
    loadRecoveries(cloudUser.id).then(backups => {
      if (!recoveryList.isConnected) return;
      recoveries = backups;
      recoveryList.innerHTML = backups.length
        ? backups.map((backup, i) => `<option value="${i}">${esc(new Date(backup.savedAt).toLocaleString())}</option>`).reverse().join('')
        : '<option value="">No preserved local copies</option>';
    }).catch(error => { if (recoveryList.isConnected) notify(`Could not load local copies: ${error.message}`); });
    $('cloud-recovery').onclick = () => {
      try {
        if (recoveryList.value === '' || !recoveries[+recoveryList.value]) { notify('No preserved local copies on this device.'); return; }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(recoveries[+recoveryList.value].data)], { type: 'application/json' }));
        a.download = 'border-planner-local-recovery.json';
        a.click();
        URL.revokeObjectURL(a.href);
      } catch (error) { notify(`Could not export local copies: ${error.message}`); }
    };
    return;
  }

  root.innerHTML = `<p class="muted">Sign in on each device with the same account to sync your garden. Each account has private data.</p>
    <label for="cloud-email">Email</label><input id="cloud-email" type="email" autocomplete="email" required>
    <label for="cloud-password">Password</label><input id="cloud-password" type="password" autocomplete="current-password" required>
    <p class="muted cloud-sync-status" id="cloud-sync-status">${esc(cloudStatus)}</p>
    <div class="row"><button class="btn" type="button" id="cloud-sign-in">Sign in</button>
    <button class="btn alt" type="button" id="cloud-sign-up">Create account</button></div>`;
  $('cloud-sign-in')?.addEventListener('click', () => authenticate('sign-in'));
  $('cloud-sign-up')?.addEventListener('click', () => authenticate('sign-up'));
}

async function authenticate(action) {
  const email = $('cloud-email')?.value.trim();
  const password = $('cloud-password')?.value || '';
  if (!email || !password) {
    updateCloudStatus('Enter your email and password.');
    return;
  }
  updateCloudStatus(action === 'sign-in' ? 'Signing in…' : 'Creating account…');
  try {
    if (action === 'sign-in') {
      const session = await cloud.signIn(email, password);
      cloudUser = session.user;
      cloudConflict = true;
      cloudStatus = 'Signed in. Checking cloud data…';
      await inspectCloudAccount();
    } else {
      const result = await cloud.signUp(email, password);
      if (!result.session) {
        updateCloudStatus('Account created. Check your email, confirm the account, then return here and sign in.');
        return false;
      }
      cloudUser = result.session.user;
      cloudConflict = true;
      await inspectCloudAccount();
    }
    return !!cloudUser;
  } catch (error) {
    updateCloudStatus(`${action === 'sign-in' ? 'Sign in' : 'Account creation'} failed: ${error.message}`);
    return false;
  }
}

const WELCOME_KEY = 'borderplanner-welcome-done';

function showWelcome() {
  const el = document.createElement('div');
  el.className = 'welcome';
  el.innerHTML = `<div class="welcome-card">
    <div class="welcome-hero" aria-hidden="true"><svg viewBox="0 0 320 190" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="wg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#dde9d5"/><stop offset="1" stop-color="#f1efe2"/></linearGradient></defs><rect width="320" height="190" fill="url(#wg)"/><circle cx="70" cy="110" r="30" fill="#d4647a" opacity=".85"/><circle cx="150" cy="82" r="42" fill="#e3a93b" opacity=".9"/><circle cx="240" cy="108" r="28" fill="#9a7bc4" opacity=".85"/><circle cx="270" cy="62" r="20" fill="#d4647a" opacity=".8"/><circle cx="150" cy="82" r="14" fill="#fff"/><ellipse cx="160" cy="215" rx="230" ry="62" fill="#2f5d3a"/></svg></div>
    <h1>Plan your garden, one border at a time.</h1>
    <p class="welcome-lead">Draw your flower beds, choose what grows where, and see it all on a map of your garden.</p>
    <button class="btn" type="button" id="welcome-skip">Start planning →</button>
    <p class="welcome-note">Optional: create an account to back up and sync</p>
    <button class="welcome-skip" type="button" id="welcome-account">Create account or sign in</button>
    <form id="welcome-form" novalidate hidden>
      <label for="cloud-email">Email</label>
      <input id="cloud-email" type="email" autocomplete="email" inputmode="email">
      <label for="cloud-password">Password</label>
      <input id="cloud-password" type="password" autocomplete="current-password">
      <p class="welcome-status" id="cloud-sync-status" role="status"></p>
      <button class="btn" type="submit" id="welcome-create">Create account</button>
      <button class="btn alt" type="button" id="welcome-signin">Sign in</button>
    </form>
    <p class="welcome-note small">Sign in to load your cloud garden. A different local garden is preserved on this device.</p>
  </div>`;
  document.body.append(el);
  const finish = goToAccount => {
    localStorage.setItem(WELCOME_KEY, '1');
    el.remove();
    if (goToAccount) showSettings();
  };
  const run = async action => {
    const buttons = el.querySelectorAll('button');
    buttons.forEach(b => { b.disabled = true; });
    const ok = await authenticate(action);
    buttons.forEach(b => { b.disabled = false; });
    if (ok) finish(!!cloudChoice);
  };
  el.querySelector('#welcome-form').onsubmit = e => { e.preventDefault(); run('sign-up'); };
  el.querySelector('#welcome-signin').onclick = () => run('sign-in');
  el.querySelector('#welcome-skip').onclick = () => finish(false);
  el.querySelector('#welcome-account').onclick = e => { el.querySelector('#welcome-form').hidden = false; e.currentTarget.hidden = true; el.querySelector('#cloud-email').focus(); };
}

function showSettings() {
  setNav('settings');
  setHeader('Account');
  main.innerHTML = `<div class="pad settings-page">
    <section class="card">
      <h2>Account & cloud sync</h2>
      <div id="cloud-sync-panel"></div>
    </section>
    <section class="card">
      <h2>Local backup</h2>
      <p class="muted">A backup file gives you an extra copy. Keep one even when cloud sync is enabled.</p>
      <div class="row"><button class="btn" id="exp">Export backup</button>
      <label class="btn alt" style="margin:0">Import backup<input type="file" id="imp" accept="application/json" hidden></label></div>
    </section>
  </div>`;
  renderCloudSettings();
  $('exp').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    a.download = `border-planner-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  $('imp').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const imported = JSON.parse(await f.text());
      if (!Array.isArray(imported.borders)) throw new Error('Not a Border Planner backup');
      if (!await ask('Replace all current data with this backup?', 'Replace')) return;
      migrate(imported);
      data = imported; save(); showList();
    } catch (err) { notify('Import failed: ' + err.message); }
  };
}

// ---------- start ----------
(async () => {
  data = await loadData();
  if (migrate(data)) await saveData(data);
  showList();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    cloud.consumeAuthRedirect();
    if (cloud.getStoredSession()) {
      const session = await cloud.restoreSession();
      cloudUser = session.user;
      cloudConflict = true;
      cloudStatus = 'Signed in. Checking cloud data…';
      await inspectCloudAccount();
    } else if (!localStorage.getItem(WELCOME_KEY)) {
      showWelcome();
    }
  } catch (error) {
    updateCloudStatus(`Local data is available, but cloud sync could not start: ${error.message}`);
  }
  const autoSync = () => {
    if (cloudUser && !cloudChoice && !savePending && !cloudSaveInProgress && ['list', 'plants', 'settings'].includes(currentNav)) {
      inspectCloudAccount({ silent: true });
    }
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoSync(); });
  window.addEventListener('online', autoSync);
  setInterval(autoSync, 60000);
})();
