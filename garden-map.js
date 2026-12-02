import { uid } from './store.js';
import { loadTypeFilter, zoneEntries, zoneVisible, mountTypeFilter } from './plant-types.js';
import { centroid, pointInPolygon } from './geometry.js';
import { createLabelLayout, labelFitsZone } from './label-layout.js';

const ORTHO_URL = 'https://geo.api.vlaanderen.be/OFW/wmts';
const WFS_URL = 'https://geo.api.vlaanderen.be/GRB/wfs';
const TILE_ORIGIN_X = 9928;
const TILE_ORIGIN_Y = 329072;
const TILE_SIZE = 256;
const TILE_MATRICES = Array.from({ length: 16 }, (_, zoom) => ({
  id: String(zoom),
  resolution: 1024 / (2 ** zoom),
  width: 2 ** zoom,
}));

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function gardenPlanning(garden) {
  garden.planning ??= {};
  garden.planning.showLabels ??= true;
  if (!['satellite', 'lines'].includes(garden.planning.viewMode)) garden.planning.viewMode = 'satellite';
  garden.planning.placements ??= [];
  garden.planning.imageBoundary ??= null;
  garden.planning.gardenBoundary ??= null;
  garden.planning.showOfficialParcel ??= false;
  return garden.planning;
}

const GI = Object.fromEntries(Object.entries({
  back: '<path d="M15 5l-7 7 7 7"/>',
  fullscreen: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  hammer: '<path d="M14 3l7 7-3 3-7-7z"/><path d="M12.5 8.5L4 17l3 3 8.5-8.5"/>',
  perimeter: '<path d="M12 3l8 6-3 11H7L4 9z" stroke-dasharray="3 3"/>',
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  pin: '<path d="M12 21s7-6 7-11a7 7 0 10-14 0c0 5 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  tag: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1"/>',
  grid: '<path d="M4 4h16v16H4zM4 12h16M12 4v16"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  pencil: '<path d="M4 20l1-5L16 4l4 4L9 19z"/><path d="M14 6l4 4"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>',
  pointMinus: '<circle cx="9" cy="12" r="4"/><path d="M16 12h6"/>',
  pointPlus: '<circle cx="9" cy="12" r="4"/><path d="M16 12h6M19 9v6"/>',
}).map(([k, v]) => [k, `<svg viewBox="0 0 24 24" aria-hidden="true">${v}</svg>`]));

function setToolsOpen(workspace, toolsToggle, open) {
  workspace.classList.toggle('garden-tools-open', open);
  toolsToggle.setAttribute('aria-expanded', String(open));
  if (!open) showTool(workspace, null);
}

function showTool(workspace, name) {
  if (name) workspace.dataset.tool = name; else delete workspace.dataset.tool;
  workspace.querySelectorAll('[data-tool-open]').forEach(button => button.classList.toggle('on', button.dataset.toolOpen === name));
  workspace.querySelectorAll('[data-tool-panel]').forEach(panel => { panel.hidden = panel.dataset.toolPanel !== name; });
}

function parcelBounds(garden) {
  const points = garden.parcel.polygons.flat(2);
  return {
    minX: Math.min(...points.map(point => point[0])),
    maxX: Math.max(...points.map(point => point[0])),
    minY: Math.min(...points.map(point => point[1])),
    maxY: Math.max(...points.map(point => point[1])),
  };
}

function geometryPath(geometry) {
  if (!geometry) return '';
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates]
    : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
  return polygons.flatMap(rings => rings).map(ring => {
    if (!Array.isArray(ring) || !ring.length) return '';
    return `M${ring.map(point => `${point[0]},${-point[1]}`).join('L')}Z`;
  }).join('');
}

function containsPoint(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function overlapsImageArea(polygon, polygons) {
  const intersects = (a, b, c, d) => {
    const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    const onSegment = (p, q, r) => Math.abs(cross(p, q, r)) < 1e-8 &&
      r.x >= Math.min(p.x, q.x) && r.x <= Math.max(p.x, q.x) &&
      r.y >= Math.min(p.y, q.y) && r.y <= Math.max(p.y, q.y);
    const abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
    return (abC * abD < 0 && cdA * cdB < 0) ||
      onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b);
  };
  return polygons.some(rings => {
    if (!rings.length || !rings[0].length) return false;
    if (polygon.some(point => containsPoint(rings[0], point.x, point.y) &&
      !rings.slice(1).some(ring => containsPoint(ring, point.x, point.y)))) return true;
    if (rings[0].some(([x, y]) => pointInPolygon({ x, y }, polygon))) return true;
    return rings.some(ring => ring.some(([x, y], i) => {
      const next = ring[(i + 1) % ring.length];
      return polygon.some((point, j) => intersects(point, polygon[(j + 1) % polygon.length], { x, y }, { x: next[0], y: next[1] }));
    }));
  });
}

function featureInsideParcel(geometry, parcelPolygons) {
  const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates]
    : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
  return polygons.some(rings => {
    const points = rings[0] || [];
    if (!points.length) return false;
    const x = (Math.min(...points.map(point => point[0])) + Math.max(...points.map(point => point[0]))) / 2;
    const y = (Math.min(...points.map(point => point[1])) + Math.max(...points.map(point => point[1]))) / 2;
    return parcelPolygons.some(parcelRings => parcelRings.length &&
      containsPoint(parcelRings[0], x, y) && !parcelRings.slice(1).some(ring => containsPoint(ring, x, y)));
  });
}

// Aerial tiles covering `view` ({x, y (SVG, = -north), w, h} in metres) at roughly `desiredResolution` metres per pixel.
export function orthoTiles(view, desiredResolution) {
  const tileCount = matrix => {
    const size = TILE_SIZE * matrix.resolution;
    const north = -view.y, south = -(view.y + view.h);
    const minCol = Math.max(0, Math.floor((view.x - TILE_ORIGIN_X) / size));
    const maxCol = Math.min(matrix.width - 1, Math.floor((view.x + view.w - TILE_ORIGIN_X) / size));
    const minRow = Math.max(0, Math.floor((TILE_ORIGIN_Y - north) / size));
    const maxRow = Math.min(matrix.width - 1, Math.floor((TILE_ORIGIN_Y - south) / size));
    return Math.max(0, maxCol - minCol + 1) * Math.max(0, maxRow - minRow + 1);
  };
  const availableMatrices = TILE_MATRICES.filter(matrix => tileCount(matrix) <= 16);
  const matrix = (availableMatrices.length ? availableMatrices : TILE_MATRICES).reduce((best, candidate) =>
    Math.abs(Math.log(candidate.resolution / desiredResolution)) <
    Math.abs(Math.log(best.resolution / desiredResolution)) ? candidate : best);
  const tileWorldSize = TILE_SIZE * matrix.resolution;
  const west = view.x, east = view.x + view.w;
  const north = -view.y, south = -(view.y + view.h);
  const minCol = Math.max(0, Math.floor((west - TILE_ORIGIN_X) / tileWorldSize));
  const maxCol = Math.min(matrix.width - 1, Math.floor((east - TILE_ORIGIN_X) / tileWorldSize));
  const minRow = Math.max(0, Math.floor((TILE_ORIGIN_Y - north) / tileWorldSize));
  const maxRow = Math.min(matrix.width - 1, Math.floor((TILE_ORIGIN_Y - south) / tileWorldSize));
  const images = [];
  for (let row = minRow; row <= maxRow; row++) {
    for (let col = minCol; col <= maxCol; col++) {
      const left = TILE_ORIGIN_X + col * tileWorldSize;
      const top = TILE_ORIGIN_Y - row * tileWorldSize;
      const query = new URLSearchParams({
        SERVICE: 'WMTS', VERSION: '1.0.0', REQUEST: 'GetTile',
        LAYER: 'ofw', STYLE: 'default', FORMAT: 'image/png',
        TILEMATRIXSET: 'BPL72VL', TILEMATRIX: matrix.id,
        TILEROW: String(row), TILECOL: String(col),
      });
      images.push(`<image href="${ORTHO_URL}?${query}" x="${left}" y="${-top}" width="${tileWorldSize}" height="${tileWorldSize}" preserveAspectRatio="none"/>`);
    }
  }
  return {
    key: `${matrix.id}/${minCol}/${maxCol}/${minRow}/${maxRow}`,
    markup: images.join(''),
  };
}

export function mountGardenMap(container, garden, { borders, plants, onChange, confirmRemove, gardens = [], activeGardenId, onSelectGarden, onRemoveGarden }) {
  const typeFilter = loadTypeFilter();
  const planning = gardenPlanning(garden);
  const bounds = parcelBounds(garden);
  const isLegacyBorder = border => !border.geo?.gardenId || !gardens.some(item => item.id === border.geo.gardenId);
  const maskId = `garden-mask-${uid()}`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('garden-map');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Interactive garden map. Drag corners to adjust the image or garden outline, drag to pan, and pinch to zoom.');
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  const parcelMask = document.createElementNS('http://www.w3.org/2000/svg', 'mask');
  parcelMask.id = maskId;
  parcelMask.setAttribute('maskUnits', 'userSpaceOnUse');
  parcelMask.setAttribute('mask-type', 'luminance');
  defs.append(parcelMask);
  const [tileLayer, parcelLayer, imageBoundaryLayer, gardenBoundaryLayer, buildingLayer, borderLayer] =
    ['tiles', 'parcel', 'image-boundary', 'garden-boundary', 'buildings', 'borders']
    .map(name => {
      const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      group.dataset.layer = name;
      return group;
    });
  tileLayer.setAttribute('mask', `url(#${maskId})`);
  borderLayer.setAttribute('mask', `url(#${maskId})`);
  svg.append(defs, tileLayer, parcelLayer, imageBoundaryLayer, gardenBoundaryLayer, buildingLayer, borderLayer);
  container.innerHTML = `
    <div class="garden-workspace">
      <section class="garden-map-stage" aria-label="Garden map workspace">
        <div class="garden-map-controls">
          <button class="gm-btn garden-mobile-exit" type="button" id="garden-exit" aria-label="Back to app" title="Back to app">${GI.back}</button>
          <button class="gm-btn" type="button" id="garden-fit" aria-label="Show whole garden" title="Show whole garden">          ${GI.fullscreen}</button>
                  </div>
        <div class="garden-rail">
          <button class="gm-btn" type="button" id="garden-toggle-tools" aria-expanded="false" aria-label="Tools" title="Tools">${GI.hammer}</button>
          <div class="garden-rail-tools">
            <button class="gm-btn" type="button" data-tool-open="gardens" aria-label="Saved gardens" title="Saved gardens">${GI.home}</button>
            <button class="gm-btn" type="button" data-tool-open="garden" aria-label="Garden perimeter" title="Garden perimeter">${GI.perimeter}</button>
            <button class="gm-btn" type="button" data-tool-open="place" aria-label="Place older borders" title="Place older borders">${GI.pin}</button>
                      </div>
                    </div>
        <div class="garden-map-wrap"></div>
        <div class="garden-map-legend">
          <span class="legend-official-parcel"><i class="garden-parcel-key"></i>Official parcel</span>
          <span class="legend-image-boundary"><i class="garden-image-boundary-key"></i>Image area</span>
          <span class="legend-garden-boundary"><i class="garden-boundary-key"></i>Garden edge</span>
          <span><i class="garden-house-key"></i>House</span>
          <span><i class="garden-border-key"></i>Placed borders</span>
        </div>
        <div class="garden-bottom">
          <div class="garden-bottom-row">
            <div class="garden-bottom-left">
              <div class="garden-map-status" id="garden-map-status" role="status" aria-live="polite"></div>
              <a class="garden-attribution" href="https://metadata.vlaanderen.be/srv/api/records/50134be3-f0cd-47c5-8f6e-4a0936287947" target="_blank" rel="noreferrer">© Digitaal Vlaanderen</a>
            </div>
            <div class="garden-toggle-stack">
              <details class="garden-filter"><summary>${GI.layers}<span>Filter plants</span></summary><div id="garden-type-filter"></div></details>
              <button class="garden-view-toggle" type="button" id="garden-label-toggle" aria-pressed="true">${GI.tag}<span>Labels</span></button>
              <button class="garden-view-toggle" type="button" id="garden-view-toggle" aria-pressed="true">${GI.layers}<span>Satellite</span></button>
            </div>
          </div>
          <aside class="garden-sheet" aria-label="Garden tools">
        <section class="garden-tool-section" data-tool-panel="gardens" hidden>
          <h3>Saved gardens</h3>
          <div class="garden-tool-actions garden-place-row">
            <select id="garden-saved-select" aria-label="Select a saved garden"></select>
            <button class="gm-btn danger" type="button" id="garden-remove-saved" aria-label="Remove garden" title="Remove garden">${GI.x}</button>
          </div>
        </section>
        <section class="garden-tool-section" data-tool-panel="garden" hidden>
          <h3>Garden perimeter</h3>
          <div class="garden-tool-actions">
            <button class="gm-btn" type="button" id="garden-draw-perimeter" aria-label="Add perimeter" title="Add perimeter">${GI.plus}</button>
            <button class="gm-btn" type="button" id="garden-edit-perimeter" aria-label="Edit perimeter" title="Edit perimeter">${GI.pencil}</button>
            <button class="gm-btn danger" type="button" id="garden-clear-perimeter" hidden aria-label="Remove perimeter" title="Remove perimeter">${GI.x}</button>
            <button class="gm-btn primary" type="button" id="garden-finish-perimeter" hidden aria-label="Save" title="Save">${GI.check}</button>
            <button class="gm-btn" type="button" id="garden-undo-perimeter" hidden aria-label="Undo point" title="Undo point">${GI.undo}</button>
            <button class="gm-btn" type="button" id="garden-add-perimeter-point" hidden aria-pressed="false" aria-label="Add point" title="Add point">${GI.pointPlus}</button>
            <button class="gm-btn" type="button" id="garden-remove-perimeter-point" hidden disabled aria-label="Remove selected point" title="Remove selected point">${GI.pointMinus}</button>
            <button class="gm-btn primary" type="button" id="garden-done-edit-perimeter" hidden aria-label="Done" title="Done">${GI.check}</button>
            <button class="gm-btn" type="button" id="garden-cancel-perimeter" hidden aria-label="Cancel" title="Cancel">${GI.x}</button>
          </div>
          <p class="garden-tool-hint" id="garden-perimeter-status"></p>
        </section>
        <section class="garden-tool-section" data-tool-panel="place" hidden>
          <h3>Place older borders</h3>
          <div class="garden-tool-actions garden-place-row">
            <select id="garden-border-select" aria-label="Border to place"></select>
            <button class="gm-btn primary" type="button" id="garden-place-border" aria-label="Place on map" title="Place on map">${GI.pin}</button>
          </div>
          <div id="garden-placements"></div>
        </section>
          </aside>
        </div>
      </section>
    </div>
  `;
  const mapWrap = container.querySelector('.garden-map-wrap');
  mapWrap.append(svg);

  const status = container.querySelector('#garden-map-status');
  tileLayer.addEventListener('error', () => {
    status.textContent = 'Imagery could not be loaded.';
  }, true);
  const placementsList = container.querySelector('#garden-placements');
  const borderSelect = container.querySelector('#garden-border-select');
  const perimeterStatus = container.querySelector('#garden-perimeter-status');
  const workspace = container.querySelector('.garden-workspace');
  const toolsToggle = container.querySelector('#garden-toggle-tools');
  const viewToggle = container.querySelector('#garden-view-toggle');
  mountTypeFilter(container.querySelector('#garden-type-filter'), typeFilter, () => draw(), { checkboxes: true });
  const view = { x: 0, y: 0, w: 1, h: 1 };
  let initialFrame;
  const state = {
    mode: 'pan',
    selectedPlacement: null,
    gesture: null,
    activePointers: new Map(),
    shapeDraft: null,
    editingKind: null,
    editSnapshot: null,
    editWasNew: false,
    selectedVertex: -1,
    tileKey: '',
    featureMarkup: '',
    featureController: null,
    featureSequence: 0,
    resizeObserver: null,
    hasFitted: false,
  };

  function outlinePoints(kind) {
    if (state.shapeDraft?.kind === kind) return state.shapeDraft.points;
    return kind === 'image' ? planning.imageBoundary || initialImageBoundary() : planning.gardenBoundary;
  }

  function initialImageBoundary() {
    const pad = 0.25, w = bounds.maxX - bounds.minX, h = bounds.maxY - bounds.minY;
    const [x0, x1, y0, y1] = [bounds.minX - w * pad, bounds.maxX + w * pad, bounds.minY - h * pad, bounds.maxY + h * pad];
    return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  }

  function imageRings() {
    const draft = state.shapeDraft?.kind === 'image' ? state.shapeDraft.points : null;
    const points = draft?.length >= 3 ? draft : planning.imageBoundary;
    return points?.length >= 3
      ? [[points.map(point => [point.x, point.y])]]
      : garden.parcel.polygons;
  }

  function activeAreaBounds() {
    const points = outlinePoints('image');
    if (points?.length >= 3) {
      return {
        minX: Math.min(...points.map(point => point.x)),
        maxX: Math.max(...points.map(point => point.x)),
        minY: Math.min(...points.map(point => point.y)),
        maxY: Math.max(...points.map(point => point.y)),
      };
    }
    return bounds;
  }

  const resizeView = () => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    view.h = view.w * rect.height / rect.width;
  };

  function fitGarden() {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const margin = 5;
    const footprint = activeAreaBounds();
    const width = Math.max(footprint.maxX - footprint.minX + margin * 2, 10);
    const height = Math.max(footprint.maxY - footprint.minY + margin * 2, 10);
    view.w = Math.max(width, height * rect.width / rect.height);
    view.h = view.w * rect.height / rect.width;
    view.x = (footprint.minX + footprint.maxX) / 2 - view.w / 2;
    view.y = -(footprint.minY + footprint.maxY) / 2 - view.h / 2;
    state.hasFitted = true;
    draw();
  }

  const pointAt = event => {
    const rect = svg.getBoundingClientRect();
    const scale = view.w / rect.width;
    return {
      x: view.x + (event.clientX - rect.left) * scale,
      y: -(view.y + (event.clientY - rect.top) * scale),
    };
  };

  function beginPinch() {
    const pointers = [...state.activePointers.values()];
    if (pointers.length < 2) return;
    if (state.gesture && !['add', 'add-outline-point', 'pan'].includes(state.gesture.type)) return;
    const [first, second] = pointers;
    const rect = svg.getBoundingClientRect();
    const centerX = (first.clientX + second.clientX) / 2;
    const centerY = (first.clientY + second.clientY) / 2;
    state.gesture = {
      type: 'pinch',
      startDistance: Math.max(1, Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY)),
      startView: { ...view },
      anchorX: view.x + (centerX - rect.left) * view.w / rect.width,
      anchorY: -(view.y + (centerY - rect.top) * view.h / rect.height),
    };
  }

  function updatePinch() {
    const gesture = state.gesture;
    const pointers = [...state.activePointers.values()];
    if (gesture?.type !== 'pinch' || pointers.length < 2) return;
    const [first, second] = pointers;
    const rect = svg.getBoundingClientRect();
    const centerX = (first.clientX + second.clientX) / 2;
    const centerY = (first.clientY + second.clientY) / 2;
    const distance = Math.max(1, Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY));
    view.w = Math.min(20000, Math.max(8, gesture.startView.w * gesture.startDistance / distance));
    view.h = view.w * rect.height / rect.width;
    view.x = gesture.anchorX - (centerX - rect.left) * view.w / rect.width;
    view.y = -gesture.anchorY - (centerY - rect.top) * view.h / rect.height;
    draw();
  }

  function tileImages() {
    return orthoTiles(view, view.w / Math.max(svg.clientWidth, 1));
  }

  function draw() {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    resizeView();
    svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
    const stroke = Math.max(view.w * 0.002, 0.15);
    const satelliteView = planning.viewMode !== 'lines';
    svg.classList.toggle('line-view', !satelliteView);
    mapWrap.classList.toggle('line-view', !satelliteView);
    tileLayer.style.display = satelliteView ? '' : 'none';
    buildingLayer.innerHTML = satelliteView ? '' : state.featureMarkup;
    if (satelliteView) {
      const tiles = tileImages();
      if (tiles.key !== state.tileKey) {
        tileLayer.innerHTML = tiles.markup;
        state.tileKey = tiles.key;
      }
    } else {
      tileLayer.replaceChildren();
      state.tileKey = '';
    }
    const parcelPolygons = garden.parcel.polygons.map(rings => rings.map(ring =>
      `M${ring.map(([x, y]) => `${x},${-y}`).join('L')}Z`).join('')).join('');
    const activeRings = imageRings();
    const imageryBoundary = activeRings.map(rings => rings.map(ring =>
      `M${ring.map(([x, y]) => `${x},${-y}`).join('L')}Z`).join('')).join('');
    parcelMask.setAttribute('x', String(view.x));
    parcelMask.setAttribute('y', String(view.y));
    parcelMask.setAttribute('width', String(view.w));
    parcelMask.setAttribute('height', String(view.h));
    parcelMask.innerHTML = `<rect x="${view.x}" y="${view.y}" width="${view.w}" height="${view.h}" fill="black"/>
      <path d="${imageryBoundary}" fill="white" fill-rule="evenodd"/>`;
    const showOfficialParcel = false;
    parcelLayer.innerHTML = showOfficialParcel
      ? `<path d="${parcelPolygons}" class="garden-parcel-casing" fill-rule="evenodd" vector-effect="non-scaling-stroke"/>
        <path d="${parcelPolygons}" class="garden-parcel-outline" fill-rule="evenodd" vector-effect="non-scaling-stroke"/>`
      : '';
    imageBoundaryLayer.innerHTML = satelliteView ? outlineMarkup('image', stroke) : '';
    gardenBoundaryLayer.innerHTML = outlineMarkup('garden', stroke);
    container.querySelector('.legend-official-parcel').hidden = !showOfficialParcel;
    container.querySelector('.legend-image-boundary').hidden = true;

    let markup = '', labelMarkup = '';
    const labels = createLabelLayout(svg, view);
    const scale = view.w / rect.width;
    const placements = [...planning.placements];
    for (const border of borders) {
      if (border.geo?.gardenId !== garden.id || border.points.length < 3 || placements.some(item => item.borderId === border.id)) continue;
      const xs = border.points.map(point => point.x), ys = border.points.map(point => point.y);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const a = (border.geo.rot || 0) * Math.PI / 180;
      placements.push({
        borderId: border.id, automatic: true, rotation: border.geo.rot || 0,
        x: border.geo.x + 0.01 * (cx * Math.cos(a) - cy * Math.sin(a)),
        y: border.geo.y - 0.01 * (cx * Math.sin(a) + cy * Math.cos(a)),
      });
    }
    for (const placement of placements) {
      const border = borders.find(item => item.id === placement.borderId);
      if (!border || border.points.length < 3) continue;
      const xs = border.points.map(point => point.x), ys = border.points.map(point => point.y);
      const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
      const centerY = (Math.min(...ys) + Math.max(...ys)) / 2;
      const angle = (placement.rotation || 0) * Math.PI / 180;
      const worldOutline = border.points.map(point => {
        const x = point.x - centerX, y = point.y - centerY;
        return {
          x: placement.x + 0.01 * (x * Math.cos(angle) - y * Math.sin(angle)),
          y: placement.y - 0.01 * (x * Math.sin(angle) + y * Math.cos(angle)),
        };
      });
      if (!overlapsImageArea(worldOutline, activeRings)) continue;
      const selected = placement.id === state.selectedPlacement;
      const visibleZones = border.zones.filter(zone => zoneVisible(zone, plants, typeFilter));
      const zones = visibleZones.map(zone => {
        const path = `${zone.points.map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`).join('')}Z`;
        const color = zoneEntries(zone, plants, typeFilter).map(entry => dataPlantColor(entry)).find(Boolean) || '#c3d6af';
        return `<path d="${path}" fill="${esc(color)}" fill-opacity=".68" stroke="#42543c" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
      }).join('');
      const outline = `${border.points.map((point, index) => `${index ? 'L' : 'M'}${point.x},${point.y}`).join('')}Z`;
      const labelFontSize = 14 * scale;
      const labelHeight = 20 * scale;
      const labelWidth = (labels.width(border.name, 14, 650, 'system-ui, sans-serif') + 16) * scale;
      const labelY = -placement.y - labelHeight - 8 * scale;
      if (planning.showLabels !== false && border.name && labelFitsZone(border.points, 0.01 / scale) &&
          labels.place(placement.x, labelY + labelHeight / 2, labelWidth / scale, 20)) {
        labelMarkup += `<g class="garden-border-label" pointer-events="none">
          <rect x="${placement.x - labelWidth / 2}" y="${labelY}" width="${labelWidth}" height="${labelHeight}" rx="${labelHeight / 2}" vector-effect="non-scaling-stroke"/>
          <text x="${placement.x}" y="${labelY + labelHeight * 0.68}" font-size="${labelFontSize}">${esc(border.name)}</text>
        </g>`;
      }
      if (planning.showLabels !== false) visibleZones.forEach(zone => {
        const names = zoneEntries(zone, plants, typeFilter).map(entry => {
          const plant = plants.find(item => item.id === entry.plantId);
          return plant ? `${plant.name}${entry.count ? ' ×' + entry.count : ''}` : '(deleted plant)';
        }).join(' · ');
        if (!names || !labelFitsZone(zone.points, 0.01 / scale)) return;
        const center = centroid(zone.points);
        const dx = center.x - centerX, dy = center.y - centerY;
        const x = placement.x + 0.01 * (dx * Math.cos(angle) - dy * Math.sin(angle));
        const y = -placement.y + 0.01 * (dx * Math.sin(angle) + dy * Math.cos(angle));
        const width = (labels.width(names, 14, 600) + 16) * scale;
        if (labels.place(x, y, width / scale, 20)) {
          labelMarkup += `<g class="garden-plant-label" pointer-events="none"><rect x="${x - width / 2}" y="${y - labelHeight / 2}" width="${width}" height="${labelHeight}" rx="${labelHeight / 2}"/><text x="${x}" y="${y + labelHeight * 0.18}" font-size="${labelFontSize}">${esc(names)}</text></g>`;
        }
      });
      const draggable = !placement.automatic && isLegacyBorder(border);
      markup += `<g ${draggable ? `data-placement="${esc(placement.id)}"` : ''} transform="translate(${placement.x},${-placement.y}) rotate(${placement.rotation || 0}) scale(0.01) translate(${-centerX},${-centerY})" class="garden-placed-border${selected ? ' selected' : ''}">
        ${zones}<path d="${outline}" fill="${selected ? '#e5a944' : '#f2d57c'}" fill-opacity=".35" stroke="${selected ? '#b54b19' : '#8a6122'}" stroke-width="3" vector-effect="non-scaling-stroke"/>
      </g>`;
    }

    borderLayer.innerHTML = markup + labelMarkup;
  }

  function outlineMarkup(kind, stroke) {
    const points = outlinePoints(kind);
    if (!points?.length) return '';
    const isDraft = state.shapeDraft?.kind === kind;
    const editable = isDraft || state.editingKind === kind || (kind === 'image' && !state.shapeDraft && !state.editingKind);
    const pointList = points.map(point => `${point.x},${-point.y}`).join(' ');
    const className = kind === 'image' ? 'garden-image-boundary' : 'garden-boundary';
    const closed = points.length >= 3;
    const shapeClass = `${className}${isDraft ? ' garden-outline-draft' : ''}`;
    const path = kind === 'image' ? '' : closed
      ? `<polygon points="${pointList}" class="${shapeClass}" stroke-width="${stroke * 2}" vector-effect="non-scaling-stroke"/>`
      : `<polyline points="${pointList}" class="${shapeClass} garden-outline-draft" stroke-width="${stroke * 2}" vector-effect="non-scaling-stroke"/>`;
    const handles = editable
      ? points.map((point, index) => {
        const selected = index === state.selectedVertex && state.editingKind === kind;
        return `<circle cx="${point.x}" cy="${-point.y}" r="${10 * view.w / svg.clientWidth}" class="garden-outline-handle garden-outline-handle-${kind}${selected ? ' selected' : ''}" data-outline-vertex="${kind}:${index}" vector-effect="non-scaling-stroke"/>`;
      }).join('')
      : '';
    return path + handles;
  }

  function dataPlantColor(entry) {
    return dataPlants.find(plant => plant.id === entry.plantId)?.color || '';
  }

  const dataPlants = plants;

  function mapPoint(event, allowSnap = true) {
    const point = pointAt(event);
    return point;
  }

  function renderPlacementControls() {
    placementsList.replaceChildren();
    for (const placement of planning.placements) {
      const border = borders.find(item => item.id === placement.borderId);
      if (!border || !isLegacyBorder(border)) continue;
      const row = document.createElement('div');
      row.className = 'garden-placement-row';
      row.classList.toggle('selected', placement.id === state.selectedPlacement);
      row.dataset.placement = placement.id;
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'garden-placement-name';
      name.textContent = border.name;
      name.onclick = () => { state.selectedPlacement = placement.id; renderPlacementControls(); draw(); };
      const rotation = document.createElement('input');
      rotation.type = 'range'; rotation.min = '-180'; rotation.max = '180'; rotation.step = '1'; rotation.value = String(placement.rotation || 0);
      rotation.setAttribute('aria-label', `${border.name} rotation in degrees`);
      const rotationLabel = document.createElement('span');
      rotationLabel.className = 'garden-rotation-value';
      rotationLabel.textContent = `${Number(placement.rotation || 0)}°`;
      rotation.oninput = () => {
        placement.rotation = Number(rotation.value);
        rotationLabel.textContent = `${placement.rotation}°`;
        draw(); onChange();
      };
      const turnLeft = document.createElement('button');
      turnLeft.type = 'button'; turnLeft.className = 'btn alt garden-turn'; turnLeft.textContent = '↶';
      turnLeft.setAttribute('aria-label', `Rotate ${border.name} 15 degrees counterclockwise`);
      const turnRight = document.createElement('button');
      turnRight.type = 'button'; turnRight.className = 'btn alt garden-turn'; turnRight.textContent = '↷';
      turnRight.setAttribute('aria-label', `Rotate ${border.name} 15 degrees clockwise`);
      const rotateBy = degrees => {
        const current = Number(placement.rotation);
        rotation.value = String(Math.max(-180, Math.min(180, (Number.isFinite(current) ? current : 0) + degrees)));
        rotation.dispatchEvent(new Event('input'));
      };
      turnLeft.onclick = () => rotateBy(-15);
      turnRight.onclick = () => rotateBy(15);
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'gm-btn danger'; remove.innerHTML = GI.x;
      remove.title = remove.ariaLabel = `Remove ${border.name}`;
      remove.onclick = async () => {
        if (!await confirmRemove(`Remove the saved map position for “${border.name}”? The border itself will be kept.`)) return;
        planning.placements = planning.placements.filter(item => item.id !== placement.id);
        if (state.selectedPlacement === placement.id) state.selectedPlacement = null;
        populateBorderSelect(); renderPlacementControls(); draw(); onChange();
      };
      const rotationControls = document.createElement('div');
      rotationControls.className = 'garden-rotation-controls';
      rotationControls.append(turnLeft, rotation, turnRight, rotationLabel);
      row.append(name, rotationControls, remove);
      placementsList.append(row);
    }
  }

  function populateBorderSelect() {
    borderSelect.replaceChildren();
    const available = borders.filter(border => border.points.length >= 3 && isLegacyBorder(border) && !planning.placements.some(item => item.borderId === border.id));
    const placeholder = document.createElement('option');
    placeholder.value = ''; placeholder.textContent = available.length ? 'Choose a border' : 'No unplaced older borders';
    borderSelect.append(placeholder);
    for (const border of available) {
      const option = document.createElement('option');
      option.value = border.id; option.textContent = border.name;
      borderSelect.append(option);
    }
    container.querySelector('#garden-place-border').disabled = !available.length;
    container.querySelector('[data-tool-open="place"]').hidden = !available.length && !planning.placements.some(item => {
      const border = borders.find(candidate => candidate.id === item.borderId);
      return border && isLegacyBorder(border);
    });
  }

  async function loadBuildingFootprints() {
    state.featureController?.abort();
    const controller = new AbortController();
    state.featureController = controller;
    const sequence = ++state.featureSequence;
    const url = new URL(WFS_URL);
    url.search = new URLSearchParams({
      service: 'WFS', version: '2.0.0', request: 'GetFeature',
      typeNames: 'GRB:GBG', outputFormat: 'application/json',
      srsName: 'EPSG:31370', count: '100',
      bbox: (() => {
        const footprint = activeAreaBounds();
        return `${footprint.minX - 5},${footprint.minY - 5},${footprint.maxX + 5},${footprint.maxY + 5},EPSG:31370`;
      })(),
    });
    status.textContent = '';
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`GRB returned HTTP ${response.status}.`);
      const collection = await response.json();
      if (sequence !== state.featureSequence) return;
      if (!Array.isArray(collection.features)) throw new Error('GRB returned an invalid feature collection.');
      const houseFeatures = collection.features.filter(feature =>
        featureInsideParcel(feature.geometry, imageRings()));
      state.featureMarkup = houseFeatures.map(feature => {
        const path = geometryPath(feature.geometry);
        return path ? `<path d="${path}" class="garden-building-feature"/>` : '';
      }).join('');
      draw();
      status.textContent = houseFeatures.length ? '' : 'No house outline found.';
    } catch (error) {
      if (error.name !== 'AbortError' && sequence === state.featureSequence) {
        status.textContent = 'House outline unavailable.';
      }
    }
  }

  function beginPlacement() {
    if (state.shapeDraft || state.editingKind) {
      status.textContent = 'Save or cancel the outline first.';
      return;
    }
    if (!borderSelect.value) {
      status.textContent = 'Choose a border first.';
      return;
    }
    state.mode = 'place';
    setToolsOpen(workspace, toolsToggle, false);
    svg.classList.add('placing');
    status.textContent = 'Tap the map to place it.';
  }

  function shapeStorageKey(kind) {
    return kind === 'image' ? 'imageBoundary' : 'gardenBoundary';
  }

  function shapeLabel(kind) {
    return kind === 'image' ? 'satellite image area' : 'garden perimeter';
  }

  function updateOutlineControls() {
    const drawing = state.shapeDraft?.kind === 'garden';
    const editing = state.editingKind === 'garden';
    const points = drawing ? state.shapeDraft.points : planning.gardenBoundary;
    const hasShape = !!planning.gardenBoundary?.length;
    container.querySelector('#garden-draw-perimeter').hidden = drawing || editing || hasShape;
    container.querySelector('#garden-edit-perimeter').hidden = drawing || editing || !hasShape;
    container.querySelector('#garden-finish-perimeter').hidden = !drawing;
    container.querySelector('#garden-undo-perimeter').hidden = !drawing;
    const addPoint = container.querySelector('#garden-add-perimeter-point');
    addPoint.hidden = !editing;
    addPoint.classList.toggle('on', editing && state.addPoint);
    addPoint.setAttribute('aria-pressed', String(editing && state.addPoint));
    const removePoint = container.querySelector('#garden-remove-perimeter-point');
    removePoint.hidden = !editing || state.selectedVertex < 0 || !points || points.length <= 3;
    removePoint.disabled = removePoint.hidden;
    container.querySelector('#garden-done-edit-perimeter').hidden = !editing;
    container.querySelector('#garden-cancel-perimeter').hidden = !drawing && !editing;
    container.querySelector('#garden-clear-perimeter').hidden = drawing || !hasShape;
    container.querySelector('#garden-finish-perimeter').disabled = (points?.length ?? 0) < 3;
    container.querySelector('#garden-undo-perimeter').disabled = !points?.length;
    perimeterStatus.textContent = drawing ? `${points.length} ${points.length === 1 ? 'point' : 'points'}`
      : editing ? (state.addPoint ? 'Tap to add a point.' : 'Drag the corners.') : '';
  }

  function startDrawing(kind) {
    if (state.shapeDraft || state.editingKind) cancelOutline();
    setViewMode('satellite');
    state.mode = 'boundary';
    state.editingKind = null;
    state.selectedVertex = -1;
    state.shapeDraft = { kind, points: [] };
    svg.classList.add('placing');
    status.textContent = 'Tap the map to add points.';
    updateOutlineControls();
    draw();
  }

  function startEditing(kind) {
    if (state.shapeDraft) cancelOutline();
    if (state.editingKind && state.editingKind !== kind) finishEditing();
    const points = planning[shapeStorageKey(kind)];
    if (!points?.length) {
      status.textContent = `Draw and save a ${shapeLabel(kind)} first.`;
      return;
    }
    state.mode = 'edit-outline';
    state.editingKind = kind;
    state.addPoint = false;
    state.editSnapshot = points.map(point => ({ ...point }));
    state.selectedVertex = -1;
    setViewMode('satellite');
    svg.classList.remove('placing');
    status.textContent = '';
    updateOutlineControls();
    draw();
  }

  function setViewMode(mode) {
    if (mode === 'lines' && state.shapeDraft) {
      status.textContent = 'Save or cancel the outline before switching to Clean Lines.';
      return;
    }
    if (mode === 'lines' && state.editingKind) finishEditing();
    planning.viewMode = mode;
    const satelliteOn = mode !== 'lines';
    viewToggle.classList.toggle('on', satelliteOn);
    viewToggle.setAttribute('aria-pressed', String(satelliteOn));
    if (mode === 'lines') {
      draw();
      loadBuildingFootprints();
    } else {
      state.featureController?.abort();
      state.featureMarkup = '';
      state.featureSequence++;
      status.textContent = '';
      draw();
    }
    onChange();
  }

  function cancelOutline() {
    if (state.editingKind && state.editSnapshot) {
      planning[shapeStorageKey(state.editingKind)] = state.editWasNew ? null : state.editSnapshot.map(point => ({ ...point }));
      onChange();
    }
    state.shapeDraft = null;
    state.editingKind = null;
    state.addPoint = false;
    state.editSnapshot = null;
    state.editWasNew = false;
    state.selectedVertex = -1;
    state.mode = 'pan';
    svg.classList.remove('placing');
    status.textContent = '';
    updateOutlineControls();
    draw();
    showTool(workspace, null);
  }

  function finishEditing() {
    if (!state.editingKind) return;
    const wasNew = state.editWasNew;
    state.editingKind = null;
    state.addPoint = false;
    state.editSnapshot = null;
    state.editWasNew = false;
    state.selectedVertex = -1;
    state.mode = 'pan';
    updateOutlineControls();
    draw();
    status.textContent = '';
    showTool(workspace, null);
    if (wasNew) onChange();
  }

  function finishOutline(kind) {
    if (state.shapeDraft?.kind !== kind || state.shapeDraft.points.length < 3) return;
    planning[shapeStorageKey(kind)] = state.shapeDraft.points.map(point => ({ ...point }));
    state.shapeDraft = null;
    state.editingKind = null;
    state.editSnapshot = null;
    state.selectedVertex = -1;
    state.mode = 'pan';
    svg.classList.remove('placing');
    updateOutlineControls();
    status.textContent = '';
    if (kind === 'image') {
      fitGarden();
      if (planning.viewMode === 'lines') loadBuildingFootprints();
    } else draw();
    showTool(workspace, null);
    onChange();
  }

  function insertOutlinePoint(kind, point) {
    const points = planning[shapeStorageKey(kind)];
    if (!points || points.length < 3) return;
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let index = 0; index < points.length; index++) {
      const a = points[index], b = points[(index + 1) % points.length];
      const dx = b.x - a.x, dy = b.y - a.y;
      const lengthSquared = dx * dx + dy * dy;
      const t = lengthSquared ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared)) : 0;
      const x = a.x + t * dx, y = a.y + t * dy;
      const distance = (point.x - x) ** 2 + (point.y - y) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index + 1;
      }
    }
    points.splice(bestIndex, 0, point);
    state.selectedVertex = bestIndex;
    updateOutlineControls();
    draw();
    onChange();
  }

  function removeSelectedOutlinePoint(kind) {
    const points = planning[shapeStorageKey(kind)];
    if (!points || points.length <= 3 || state.selectedVertex < 0) return;
    points.splice(state.selectedVertex, 1);
    state.selectedVertex = -1;
    updateOutlineControls();
    draw();
    onChange();
  }

  function finishPlacement(event) {
    const point = mapPoint(event);
    const border = borders.find(item => item.id === borderSelect.value);
    if (!border) return;
    const id = uid();
    // A border drawn over the satellite image already knows where it is.
    const geo = border.geo?.gardenId === garden.id ? border.geo : null;
    if (geo) {
      const xs = border.points.map(p => p.x), ys = border.points.map(p => p.y);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const a = (geo.rot || 0) * Math.PI / 180;
      const dx = 0.01 * (cx * Math.cos(a) - cy * Math.sin(a)), dy = 0.01 * (cx * Math.sin(a) + cy * Math.cos(a));
      planning.placements.push({ id, borderId: border.id, x: geo.x + dx, y: geo.y - dy, rotation: geo.rot || 0 });
    } else {
      planning.placements.push({ id, borderId: border.id, x: point.x, y: point.y, rotation: 0 });
    }
    state.selectedPlacement = id;
    populateBorderSelect(); renderPlacementControls();
    state.mode = 'pan'; svg.classList.remove('placing');
    status.textContent = geo ? `${border.name} placed where you drew it.` : `${border.name} placed. Drag it to move.`;
    draw(); onChange();
  }

  svg.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    svg.setPointerCapture(event.pointerId);
    state.activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    if (state.activePointers.size > 1) {
      beginPinch();
      return;
    }
    const point = pointAt(event);
    const imageHandle = event.target.closest?.('[data-outline-vertex^="image:"]');
    if (imageHandle && state.mode === 'pan' && !state.editingKind && !state.shapeDraft) {
      const hadBoundary = !!planning.imageBoundary?.length;
      if (!hadBoundary) planning.imageBoundary = initialImageBoundary();
      const index = Number(imageHandle.dataset.outlineVertex.split(':')[1]);
      state.gesture = {
        type: 'move-outline-point', pointerId: event.pointerId, kind: 'image', index,
        startX: point.x, startY: point.y, point: { ...planning.imageBoundary[index] }, hadBoundary,
      };
      return;
    }
    if (state.mode === 'place' || state.mode === 'boundary') {
      state.gesture = {
        type: 'add', mode: state.mode, kind: state.shapeDraft?.kind,
        pointerId: event.pointerId, start: point, clientX: event.clientX, clientY: event.clientY,
      };
      return;
    }
    if (state.mode === 'edit-outline') {
      const handle = event.target.closest?.('[data-outline-vertex]');
      if (handle) {
        const [kind, index] = handle.dataset.outlineVertex.split(':');
        state.editingKind = kind;
        state.selectedVertex = Number(index);
        state.gesture = {
          type: 'move-outline-point', pointerId: event.pointerId, kind, index: Number(index), startX: point.x, startY: point.y,
          point: { ...planning[shapeStorageKey(kind)][Number(index)] },
        };
        updateOutlineControls();
        draw();
      } else {
        state.gesture = {
          type: 'add-outline-point', pointerId: event.pointerId, kind: state.editingKind,
          clientX: event.clientX, clientY: event.clientY,
        };
      }
      return;
    }
    const target = event.target.closest?.('[data-placement]');
    if (target) {
      const id = target.dataset.placement;
      const placement = planning.placements.find(item => item.id === id);
      if (placement) {
        state.selectedPlacement = id;
        state.gesture = { type: 'move-border', pointerId: event.pointerId, id, start: point, x: placement.x, y: placement.y };
        renderPlacementControls();
      }
    } else {
      state.gesture = { type: 'pan', tap: true, pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, x: view.x, y: view.y };
    }
    draw();
  });

  svg.addEventListener('pointermove', event => {
    const activePointer = state.activePointers.get(event.pointerId);
    if (activePointer) {
      activePointer.clientX = event.clientX;
      activePointer.clientY = event.clientY;
    }
    let gesture = state.gesture;
    if (!gesture || !svg.hasPointerCapture(event.pointerId)) return;
    if (gesture.type === 'pinch') {
      updatePinch();
      return;
    }
    if (gesture.pointerId !== event.pointerId) return;
    if (gesture.type === 'add' || gesture.type === 'add-outline-point') {
      if (Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 8) return;
      gesture = {
        type: 'pan', pointerId: event.pointerId, clientX: gesture.clientX, clientY: gesture.clientY,
        x: view.x, y: view.y,
      };
      state.gesture = gesture;
    }
    if (gesture.type === 'move-outline-point') {
      const point = pointAt(event);
      const points = planning[shapeStorageKey(gesture.kind)];
      const vertex = points?.[gesture.index];
      if (vertex) {
        vertex.x = gesture.point.x + point.x - gesture.startX;
        vertex.y = gesture.point.y + point.y - gesture.startY;
        draw();
      }
    } else if (gesture.type === 'move-border') {
      const point = pointAt(event);
      const placement = planning.placements.find(item => item.id === gesture.id);
      if (placement) {
        placement.x = gesture.x + point.x - gesture.start.x;
        placement.y = gesture.y + point.y - gesture.start.y;
        draw();
      }
    } else if (gesture.type === 'pan') {
      const scale = view.w / svg.getBoundingClientRect().width;
      view.x = gesture.x - (event.clientX - gesture.clientX) * scale;
      view.y = gesture.y - (event.clientY - gesture.clientY) * scale;
      draw();
    }
  });

  const endGesture = event => {
    state.activePointers.delete(event.pointerId);
    const gesture = state.gesture;
    if (gesture?.type === 'pinch') {
      if (state.activePointers.size > 1) {
        updatePinch();
      } else if (state.activePointers.size) {
        const [pointerId, point] = state.activePointers.entries().next().value;
        state.gesture = {
          type: 'pan', pointerId, clientX: point.clientX, clientY: point.clientY,
          x: view.x, y: view.y,
        };
      } else {
        state.gesture = null;
      }
      return;
    }
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    state.gesture = null;
    if (gesture.type === 'add') {
      if (event.type === 'pointerup' && Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 8) {
        if (gesture.mode === 'boundary') {
          state.shapeDraft.points.push(mapPoint(event, false));
          updateOutlineControls();
          draw();
        } else {
          finishPlacement(event);
        }
      }
    } else if (gesture.type === 'add-outline-point') {
      if (state.addPoint && event.type === 'pointerup' && Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 8) {
        insertOutlinePoint(gesture.kind, mapPoint(event, false));
      }
    } else if (gesture.type === 'move-outline-point') {
      if (event.type === 'pointerup') {
        updateOutlineControls();
        onChange();
      } else {
        if (gesture.hadBoundary === false) planning.imageBoundary = null;
        else if (planning[shapeStorageKey(gesture.kind)]?.[gesture.index]) planning[shapeStorageKey(gesture.kind)][gesture.index] = gesture.point;
        draw();
      }
    } else if (gesture.type === 'pan') {
      const tapped = gesture.tap && event.type === 'pointerup' && Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 8;
      if (tapped && state.selectedPlacement) {
        state.selectedPlacement = null;
        renderPlacementControls();
        draw();
      }
    } else if (gesture.type === 'move-border') {
      onChange();
    }
  };
  svg.addEventListener('pointerup', endGesture);
  svg.addEventListener('pointercancel', endGesture);
  svg.addEventListener('wheel', event => {
    event.preventDefault();
    const point = pointAt(event);
    const rect = svg.getBoundingClientRect();
    const fx = (event.clientX - rect.left) / rect.width;
    const fy = (event.clientY - rect.top) / rect.height;
    view.w = Math.min(20000, Math.max(8, view.w * (event.deltaY > 0 ? 1.2 : 1 / 1.2)));
    view.h = view.w * rect.height / rect.width;
    view.x = point.x - fx * view.w;
    view.y = -point.y - fy * view.h;
    draw();
  }, { passive: false });

  const labelToggle = container.querySelector('#garden-label-toggle');
  const syncLabelToggle = () => {
    labelToggle.classList.toggle('on', planning.showLabels !== false);
    labelToggle.setAttribute('aria-pressed', String(planning.showLabels !== false));
  };
  syncLabelToggle();
  labelToggle.onclick = () => {
    planning.showLabels = planning.showLabels === false;
    syncLabelToggle();
    draw(); onChange();
  };
  viewToggle.onclick = () => setViewMode(planning.viewMode === 'lines' ? 'satellite' : 'lines');
  viewToggle.classList.toggle('on', planning.viewMode !== 'lines');
  viewToggle.setAttribute('aria-pressed', String(planning.viewMode !== 'lines'));

  container.querySelector('#garden-fit').onclick = fitGarden;
  container.querySelector('#garden-exit').onclick = () => {
    document.querySelector('#nav [data-nav="list"]')?.click();
  };
  toolsToggle.onclick = () => {
    if (state.editingKind) finishEditing();
    setToolsOpen(workspace, toolsToggle, !workspace.classList.contains('garden-tools-open'));
  };
  function openTool(name) {
    if (state.editingKind && state.editingKind !== name) finishEditing();
    if (name === 'garden') {
      const isNew = !planning.gardenBoundary?.length;
      if (isNew) {
        planning.gardenBoundary = [
          { x: bounds.minX, y: bounds.minY }, { x: bounds.maxX, y: bounds.minY },
          { x: bounds.maxX, y: bounds.maxY }, { x: bounds.minX, y: bounds.maxY },
        ];
      }
      startEditing('garden');
      state.editWasNew = isNew;
      updateOutlineControls();
      draw();
    }
    showTool(workspace, name);
  }
  container.querySelectorAll('[data-tool-open]').forEach(button => {
    button.onclick = () => {
      const name = button.dataset.toolOpen;
      if (workspace.dataset.tool !== name) return openTool(name);
      if (state.editingKind) finishEditing(); else showTool(workspace, null);
    };
  });
  const savedSelect = container.querySelector('#garden-saved-select');
  for (const item of gardens) {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = item.address;
    option.selected = item.id === activeGardenId;
    savedSelect.append(option);
  }
  savedSelect.onchange = () => onSelectGarden?.(savedSelect.value);
  container.querySelector('#garden-remove-saved').onclick = () => onRemoveGarden?.(savedSelect.value);
  container.querySelector('[data-tool-open="gardens"]').hidden = gardens.length < 2;
  container.querySelector('#garden-place-border').onclick = beginPlacement;
  container.querySelector('#garden-draw-perimeter').onclick = () => startDrawing('garden');
  container.querySelector('#garden-edit-perimeter').onclick = () =>
    state.editingKind === 'garden' ? cancelOutline() : startEditing('garden');
  container.querySelector('#garden-finish-perimeter').onclick = () => finishOutline('garden');
  container.querySelector('#garden-undo-perimeter').onclick = () => {
    state.shapeDraft?.kind === 'garden' && state.shapeDraft.points.pop();
    updateOutlineControls(); draw();
  };
  container.querySelector('#garden-remove-perimeter-point').onclick = () => removeSelectedOutlinePoint('garden');
  container.querySelector('#garden-add-perimeter-point').onclick = () => {
    if (state.editingKind !== 'garden') return;
    state.addPoint = !state.addPoint;
    updateOutlineControls();
  };
  container.querySelector('#garden-done-edit-perimeter').onclick = finishEditing;
  container.querySelector('#garden-cancel-perimeter').onclick = cancelOutline;
  container.querySelector('#garden-clear-perimeter').onclick = async () => {
    if (!await confirmRemove('Remove the garden perimeter?')) return;
    finishEditing();
    planning.gardenBoundary = null;
    updateOutlineControls();
    draw();
    onChange();
  };

  function resizeMap() {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (!state.hasFitted) {
      fitGarden();
      return;
    }
    const centerY = view.y + view.h / 2;
    view.h = view.w * rect.height / rect.width;
    view.y = centerY - view.h / 2;
    draw();
  }

  populateBorderSelect();
  renderPlacementControls();
  updateOutlineControls();
  state.resizeObserver = new ResizeObserver(resizeMap);
  document.fonts.ready.then(() => { if (svg.isConnected) draw(); });
  state.resizeObserver.observe(svg);
  initialFrame = requestAnimationFrame(fitGarden);
  if (planning.viewMode === 'lines') loadBuildingFootprints();
  return () => {
    cancelAnimationFrame(initialFrame);
    state.resizeObserver.disconnect();
    state.featureController?.abort();
  };
}
