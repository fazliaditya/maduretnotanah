'use strict';

const API = '/api';
const ROLE_LABELS = { superadmin: 'SUPERADMIN', admin: 'ADMIN', user: 'PENGGUNA', guest: 'TAMU' };
const PARCEL_PALETTE = [
  '#b99b70', '#8eaa91', '#8fa9bd', '#c18c76', '#aa9abc', '#c0ad72',
  '#76a69a', '#c18f9a', '#9aa7b4', '#c49d76', '#829d7d', '#a79eae'
];
const LANDUSE_COLORS = {
  'Permukiman': '#d96f63',
  'Tegalan': '#c69a55',
  'Sawah': '#6fae72',
  'Lahan Terbuka': '#b7b3a7',
  'Kebun Campur': '#4f9975',
  'Pendidikan Menengah': '#8d7bb8',
  'Perdagangan Jasa': '#5799c7',
  'Pemerintahan': '#c98555',
  'Pendidikan Dasar': '#ad78a5',
  'Jalan': '#d0c5a5'
};

let token = localStorage.getItem('terraloka_token') || '';
let currentUser = null;
let layers = [];
let selectedLayerId = null;
let map = null;
let mapLayers = {};
let measureGroup = null;
let activeTool = null;
let measurePoints = [];
let selectedLeafletLayer = null;
let selectedFeature = null;
let tableOffset = 0;
let tableTotal = 0;
let tableSearchTimer = null;
let searchTimer = null;
let toastTimer = null;
let mapHasFitted = false;
let legendExpanded = false;
let layerSearchText = '';
let expandedLayerId = null;
const layerOpacityPreference = {};
const LAYER_GEOMETRY_LABELS = {Polygon:'Poligon',MultiPolygon:'Poligon',Point:'Titik',MultiPoint:'Titik',LineString:'Garis',MultiLineString:'Garis'};
function cleanDisplayName(value) {
  return String(value ?? '').replace(/\s+[—–]\s+/g,' ').replace(/\s{2,}/g,' ').trim();
}
function humanGeometry(value) { return LAYER_GEOMETRY_LABELS[value] || String(value || 'Spasial'); }
function layerOpacity(layer) { return layerOpacityPreference[Number(layer.id)] ?? 100; }
function layerStyleWithOpacity(layer, feature) {
  const style=styleForFeature(layer,feature), factor=layerOpacity(layer)/100;
  return {...style,opacity:(style.opacity ?? 1)*factor,fillOpacity:(style.fillOpacity ?? 1)*factor};
}
function updateLayerOpacity(layer,value) {
  layerOpacityPreference[Number(layer.id)] = Math.min(100,Math.max(10,Number(value)||100));
  const group=mapLayers[layer.id]?.group;
  if(group && typeof group.setStyle==='function')group.setStyle(feature=>layerStyleWithOpacity(layer,feature));
}
function zoomToLayer(layer) {
  const bounds=mapLayers[layer.id]?.group?.getBounds();
  if(bounds?.isValid())map.fitBounds(bounds.pad(.10),{maxZoom:19});
  else if(layer.visible)loadLayerOnMap(layer).then(()=>zoomToLayerLoaded(layer));
  else showToast('Aktifkan layer untuk melihat lokasinya.',true);
}
function zoomToLayerLoaded(layer) {
  const bounds=mapLayers[layer.id]?.group?.getBounds();
  if(bounds?.isValid())map.fitBounds(bounds.pad(.10),{maxZoom:19});
}


const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[char]));
}
function showToast(message, isError = false) {
  const el = $('#toast'); if (!el) return;
  el.textContent = message; el.classList.toggle('error', isError); el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 3400);
}
async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (token && !path.startsWith('/auth/')) headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API}${path}`, { ...options, headers });
  const type = response.headers.get('content-type') || '';
  if (!response.ok) {
    let message = `Permintaan gagal (${response.status}).`;
    try {
      const body = type.includes('application/json') ? await response.json() : { detail: await response.text() };
      const detail = body.detail || body.message;
      if (Array.isArray(detail)) message = detail.map(item => item.msg || item.message || 'Data tidak valid').join('. ');
      else if (typeof detail === 'string') message = detail;
    } catch (_) {}
    if (response.status === 401 && token && !path.startsWith('/auth/')) logout(false);
    throw new Error(message);
  }
  if (type.includes('application/json')) return response.json();
  return response;
}
function showView(id) {
  $$('.view').forEach((el) => el.classList.toggle('is-visible', el.id === id));
  window.scrollTo(0, 0);
  if (id === 'appView' && map) setTimeout(() => map.invalidateSize(true), 180);
}
function showHome() { showView('homeView'); }
function setAuthMode(mode = 'login') {
  const register = mode === 'register';
  $('#loginForm').hidden = register;
  $('#registerForm').hidden = !register;
  $('#authTitle').textContent = register ? 'Buat akun baru.' : 'Selamat datang.';
  $('#authSubtitle').textContent = register
    ? 'Daftar sebagai Tamu atau Pengguna untuk mengakses ruang peta.'
    : 'Masuk untuk membuka ruang kerja peta.';
  $('#showLoginTab').classList.toggle('active', !register);
  $('#showRegisterTab').classList.toggle('active', register);
  $('#showLoginTab').setAttribute('aria-selected', String(!register));
  $('#showRegisterTab').setAttribute('aria-selected', String(register));
  ['#loginError', '#registerError'].forEach(selector => {
    const el = $(selector); el.textContent = ''; el.classList.remove('show');
  });
}
function showLogin() { setAuthMode('login'); showView('loginView'); }
function showRegister() { setAuthMode('register'); showView('loginView'); }
function initials(name) { return String(name || 'T').split(/\s+/).slice(0,2).map(x => x[0] || '').join('').toUpperCase(); }
const ROLE_ACCESS = {
  superadmin: {
    manageLayers: true, manageUsers: true, search: true, table: true,
    measure: true, export: true, digitize: true,
    title: 'Administrator utama',
    summary: 'Akses penuh: pengelolaan akun, layer, data spasial, digitasi, analisis, dan ekspor.'
  },
  admin: {
    manageLayers: true, manageUsers: false, search: true, table: true,
    measure: true, export: true, digitize: true,
    title: 'Administrator data',
    summary: 'Mengelola layer dan data spasial, membuat digitasi, mengukur, serta ekspor. Tidak mengelola akun.'
  },
  user: {
    manageLayers: false, manageUsers: false, search: true, table: true,
    measure: true, export: true, digitize: true,
    title: 'Pengguna analisis',
    summary: 'Dapat mencari persil, mengukur luas atau jarak, membuat digitasi sendiri, dan mengunduh hasilnya.'
  },
  guest: {
    manageLayers: false, manageUsers: false, search: false, table: false,
    measure: false, export: false, digitize: false,
    title: 'Akses tamu',
    summary: 'Hanya dapat melihat peta, mengganti peta dasar, dan membaca informasi umum objek. Data identifikasi persil dibatasi.'
  }
};
function hasCapability(capability) {
  const role = currentUser?.role || 'guest';
  return ROLE_ACCESS[role]?.[capability] === true;
}
function roleCanEdit() { return hasCapability('manageLayers'); }
function roleCanManageUsers() { return hasCapability('manageUsers'); }
function applyRolePermissions() {
  const role = currentUser?.role || 'guest';
  const access = ROLE_ACCESS[role] || ROLE_ACCESS.guest;
  $$('[data-capability]').forEach(el => {
    el.classList.toggle('hidden-by-role', !hasCapability(el.dataset.capability));
  });
  $$('[data-can-upload]').forEach(el => el.classList.toggle('hidden-by-role', !hasCapability('manageLayers')));
  $$('[data-can-export]').forEach(el => el.classList.toggle('hidden-by-role', !hasCapability('export')));
  $$('[data-superadmin]').forEach(el => el.classList.toggle('hidden-by-role', !hasCapability('manageUsers')));
  document.body.dataset.role = role;
  $('#userName').textContent = currentUser?.name || 'Pengguna';
  $('#userRole').textContent = ROLE_LABELS[role] || role.toUpperCase();
  $('#userAvatar').textContent = initials(currentUser?.name);
  const note = $('#roleAccessNote');
  if (note) {
    note.innerHTML = `<strong>${escapeHtml(access.title)}</strong><span>${escapeHtml(access.summary)}</span>`;
  }
}
async function handleLogin(event) {
  event.preventDefault();
  const button = $('#loginSubmit'); const error = $('#loginError');
  error.classList.remove('show'); error.textContent = ''; button.disabled = true; button.textContent = 'Memeriksa akun...';
  try {
    const result = await api('/auth/login', { method:'POST', body:JSON.stringify({ email:$('#loginEmail').value.trim(), password:$('#loginPassword').value }) });
    token = result.access_token; currentUser = result.user;
    localStorage.setItem('terraloka_token', token); localStorage.setItem('terraloka_user', JSON.stringify(currentUser));
    await enterWorkspace(); showToast(`Selamat datang, ${currentUser.name}.`);
  } catch (err) { error.textContent = err.message; error.classList.add('show'); }
  finally { button.disabled = false; button.innerHTML = 'Masuk ke sistem <span>↗</span>'; }
}
async function handleRegister(event) {
  event.preventDefault();
  const button = $('#registerSubmit');
  const error = $('#registerError');
  error.textContent = ''; error.classList.remove('show');
  const password = $('#registerPassword').value;
  if (password !== $('#registerConfirm').value) {
    error.textContent = 'Konfirmasi kata sandi tidak sama.';
    error.classList.add('show');
    return;
  }
  button.disabled = true;
  button.textContent = 'Mendaftarkan akun...';
  try {
    const result = await api('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: $('#registerName').value.trim(),
        email: $('#registerEmail').value.trim(),
        password,
        role: $('#registerRole').value
      })
    });
    token = result.access_token;
    currentUser = result.user;
    localStorage.setItem('terraloka_token', token);
    localStorage.setItem('terraloka_user', JSON.stringify(currentUser));
    $('#registerForm').reset();
    await enterWorkspace();
    showToast('Akun berhasil dibuat. Selamat datang di Terraloka.');
  } catch (err) {
    error.textContent = Array.isArray(err.message) ? 'Data pendaftaran tidak valid.' : String(err.message);
    error.classList.add('show');
  } finally {
    button.disabled = false;
    button.innerHTML = 'Buat akun <span>↗</span>';
  }
}

async function enterWorkspace() {
  applyRolePermissions(); showView('appView');
  const workspace = $('.map-workspace');
  workspace.classList.add('panel-right-hidden');
  workspace.classList.remove('mobile-detail-open');
  await loadLayers(); initMap();
  initDigitasi();
  if (typeof initSpatialTools === 'function') await initSpatialTools();
  setTimeout(async () => { map.invalidateSize(true); await refreshVisibleLayers(true); }, 160);
}
function logout(showMessage = true) {
  resetDigitasiSession();
  if (typeof clearSpatialSession === 'function') clearSpatialSession();
  token = ''; currentUser = null; localStorage.removeItem('terraloka_token'); localStorage.removeItem('terraloka_user');
  if (map) { Object.values(mapLayers).forEach(item => map.removeLayer(item.group)); mapLayers = {}; }
  if (measureGroup) measureGroup.clearLayers();
  $('#mapLegend')?.remove();
  showHome(); if (showMessage) showToast('Anda telah keluar dari sistem.');
}
async function restoreSession() {
  if (!token) return showHome();
  try { currentUser = await api('/auth/me'); localStorage.setItem('terraloka_user', JSON.stringify(currentUser)); await enterWorkspace(); }
  catch (_) { logout(false); }
}
async function loadLayers() {
  const previousVisibility = new Map(layers.map(layer => [Number(layer.id), layer.visible]));
  layers = await api('/layers');
  if (!layers.length) { $('#layerList').innerHTML = '<div class="loading-line">Belum ada layer. Unggah data spasial untuk memulai.</div>'; renderLayersLegend(); return; }
  if (!selectedLayerId || !layers.some(x => Number(x.id) === Number(selectedLayerId))) {
    const parcel = layers.find(x => x.name.toLowerCase().includes('persil'));
    selectedLayerId = Number((parcel || layers[0]).id);
  }
  layers.forEach(layer => {
    if (previousVisibility.has(Number(layer.id))) {
      layer.visible = previousVisibility.get(Number(layer.id));
    } else if (typeof layer.visible !== 'boolean') {
      const kind = layerKind(layer);
      layer.visible = ['parcel','boundary','toponym','road'].includes(kind);
    }
  });
  renderLayers(); renderTableLayerOptions(); renderLayersLegend();
}
function layerKind(layer) {
  const source = String(layer.source_name || '').toLowerCase();
  const name = String(layer.name || '').toLowerCase();
  if (source.includes('toponim') || name.includes('toponim')) return 'toponym';
  if (source === 'jalan' || name.includes('jaringan jalan')) return 'road';
  if (source.includes('zona_nilai_tanah') || name.includes('zona nilai')) return 'znt';
  if (name.includes('penggunaan') || source.includes('penggunaan lahan')) return 'landuse';
  if (name.includes('batas') || source.includes('batas administrasi')) return 'boundary';
  return 'parcel';
}
function layerSwatch(layer) {
  const kind = layerKind(layer);
  if (kind === 'parcel') return `linear-gradient(90deg,${PARCEL_PALETTE.slice(0,6).join(',')})`;
  if (kind === 'landuse') return `linear-gradient(90deg,${Object.values(LANDUSE_COLORS).slice(0,6).join(',')})`;
  return ({toponym:'#56c6e8',road:'#e8c28a',znt:'#97b5dc',boundary:'#f2e8d5'})[kind] || '#f2e8d5';
}
function renderLayers() {
  const container=$('#layerList');
  container.replaceChildren();
  const term=layerSearchText.toLocaleLowerCase('id-ID');
  const shown=layers.filter(layer=>[layer.name,layer.source_name,layer.geometry_type,layerKind(layer)]
    .some(value=>String(value||'').toLocaleLowerCase('id-ID').includes(term)));
  const counter=$('#layerCount');
  if(counter)counter.textContent=`${shown.length} dari ${layers.length} layer`;
  if(!shown.length){container.innerHTML='<p class="layer-empty">Tidak ada layer yang cocok.</p>';return;}
  const labels={parcel:'Persil tanah',landuse:'Penggunaan lahan',boundary:'Administrasi',toponym:'Toponimi',road:'Jaringan jalan',znt:'Zona nilai tanah'};
  shown.forEach(layer=>{
    const id=Number(layer.id), selected=id===Number(selectedLayerId), opened=expandedLayerId===id;
    const canDelete=roleCanEdit();
    const row=document.createElement('div');
    row.className=`layer-row clean-layer-row ${selected?'is-selected':''} ${layer.visible?'is-visible':''}`;
    const visibleText=layer.visible?'Aktif':'Nonaktif';
    const count=Number(layer.feature_count||0).toLocaleString('id-ID');
    row.innerHTML=`<div class="clean-layer-main">
        <label class="layer-toggle" title="Tampilkan ${escapeHtml(cleanDisplayName(layer.name))}">
          <input type="checkbox" ${layer.visible?'checked':''} aria-label="Tampilkan ${escapeHtml(cleanDisplayName(layer.name))}">
        </label>
        <button type="button" class="layer-row-label layer-choose" title="Pilih ${escapeHtml(cleanDisplayName(layer.name))}">
          <strong>${escapeHtml(cleanDisplayName(layer.name))}</strong>
          <small>${count} fitur · ${escapeHtml(humanGeometry(layer.geometry_type))} · ${visibleText}</small>
        </button>
        <button class="layer-options-toggle" type="button" aria-expanded="${opened}" aria-label="Pengaturan ${escapeHtml(cleanDisplayName(layer.name))}">${opened?'Tutup':'Detail'}</button>
      </div>
      <div class="layer-extra" ${opened?'':'hidden'}>
        <dl class="layer-metadata"><div><dt>Kategori</dt><dd>${escapeHtml(labels[layerKind(layer)]||'Data spasial')}</dd></div>
        <div><dt>Jumlah objek</dt><dd>${count}</dd></div>
        <div><dt>Geometri</dt><dd>${escapeHtml(humanGeometry(layer.geometry_type))}</dd></div>
        <div><dt>Sistem koordinat</dt><dd>WGS 84</dd></div></dl>
        <label class="layer-opacity-label">Opasitas layer <output>${layerOpacity(layer)}%</output>
        <input type="range" class="layer-opacity-input" min="10" max="100" step="10" value="${layerOpacity(layer)}" aria-label="Opasitas layer ${escapeHtml(cleanDisplayName(layer.name))}"></label>
        <div class="layer-text-actions">
          <button type="button" data-layer-action="focus">Fokus ke layer</button>
          ${hasCapability('export')?'<button type="button" data-layer-action="export">Unduh layer</button>':''}
          ${canDelete?'<button type="button" data-layer-action="delete">Hapus layer</button>':''}
        </div>
      </div>`;
    row.querySelector('.layer-toggle input').addEventListener('change',async e=>{
      layer.visible=e.target.checked;
      if(!layer.visible && mapLayers[layer.id]){map.removeLayer(mapLayers[layer.id].group);delete mapLayers[layer.id];}
      renderLayers();renderLayersLegend();
      if(layer.visible)await loadLayerOnMap(layer);
    });
    const choose=()=>{
      selectedLayerId=id;
      if($('#downloadLayerName')) {$('#downloadLayerName').value='';$('#downloadLayerName').placeholder=cleanDisplayName(layer.name);}
      renderLayers();renderTableLayerOptions();
    };
    row.querySelector('.layer-choose').addEventListener('click',choose);
    row.querySelector('.layer-options-toggle').addEventListener('click',()=>{
      selectedLayerId=id;expandedLayerId=opened?null:id;
      renderLayers();renderTableLayerOptions();
    });
    row.querySelector('.layer-opacity-input').addEventListener('input',e=>{
      updateLayerOpacity(layer,e.target.value);
      row.querySelector('output').textContent=`${layerOpacity(layer)}%`;
    });
    row.querySelectorAll('[data-layer-action]').forEach(button=>button.addEventListener('click',async(event)=>{
      if(button.dataset.layerAction==='focus')zoomToLayer(layer);
      else if(button.dataset.layerAction==='export'){
        // Menu ekspor berada di luar panel; jangan tutup pada event click dokumen.
        event.stopPropagation();
        selectedLayerId=id;
        $('#downloadLayerName').value='';$('#downloadLayerName').placeholder=cleanDisplayName(layer.name);
        renderTableLayerOptions();
        $('#exportMenu').classList.add('show');
        showToast('Pilih format unduhan melalui menu Ekspor di bagian atas peta.');
      } else if(button.dataset.layerAction==='delete'){
        if(!confirm(`Hapus layer "${cleanDisplayName(layer.name)}" beserta seluruh fiturnya?`))return;
        try{
          await api(`/layers/${layer.id}`,{method:'DELETE'});
          if(mapLayers[layer.id])map.removeLayer(mapLayers[layer.id].group);
          delete mapLayers[layer.id];expandedLayerId=null;
          await loadLayers();renderLayersLegend();showToast('Layer berhasil dihapus.');
        }catch(err){showToast(err.message,true);}
      }
    }));
    container.appendChild(row);
  });
}
function setAllLayerVisibility(visible) {
  layers.forEach(layer=>{layer.visible=visible;});
  if(!visible){Object.values(mapLayers).forEach(item=>map.removeLayer(item.group));mapLayers={};}
  renderLayers();renderLayersLegend();
  if(visible)refreshVisibleLayers(false);
}
function renderTableLayerOptions() {
  const select = $('#tableLayerSelect'); if (!select) return;
  const current = String(selectedLayerId || '');
  select.innerHTML = layers.map(layer => `<option value="${layer.id}">${escapeHtml(cleanDisplayName(layer.name))}</option>`).join('');
  if (current) select.value = current;
}
function hashString(value) { let hash = 0; const text = String(value ?? ''); for (let i=0;i<text.length;i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0; return Math.abs(hash); }
function parcelColor(feature) {
  const p = feature.properties || {};
  const key = p.OBJECTID || feature.id || p.NO_NIB || p.NO_HM || 'persil';
  const numericKey = Number(key);
  const seed = Number.isFinite(numericKey) ? Math.trunc(Math.abs(numericKey)) : hashString(key);
  return PARCEL_PALETTE[seed % PARCEL_PALETTE.length];
}
function normalizeLanduse(value) {
  const raw = String(value ?? '').trim().toLocaleLowerCase('id-ID')
    .replace(/[\s_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  const aliases = {
    'permukiman': 'Permukiman',
    'pemukiman': 'Permukiman',
    'tegalan': 'Tegalan',
    'tegal': 'Tegalan',
    'sawah': 'Sawah',
    'lahan terbuka': 'Lahan Terbuka',
    'tanah kosong': 'Lahan Terbuka',
    'kebun campur': 'Kebun Campur',
    'kebun': 'Kebun Campur',
    'perdagangan jasa': 'Perdagangan Jasa',
    'perdagangan dan jasa': 'Perdagangan Jasa',
    'jasa perdagangan': 'Perdagangan Jasa',
    'pendidikan menengah': 'Pendidikan Menengah',
    'sekolah menengah': 'Pendidikan Menengah',
    'pendidikan dasar': 'Pendidikan Dasar',
    'sekolah dasar': 'Pendidikan Dasar',
    'pemerintahan': 'Pemerintahan',
    'kantor pemerintahan': 'Pemerintahan',
    'jalan': 'Jalan',
    'jalan raya': 'Jalan'
  };
  return aliases[raw] || Object.keys(LANDUSE_COLORS).find(name => name.toLocaleLowerCase('id-ID') === raw) || null;
}
function landuseColor(feature) {
  const p = feature.properties || {};
  const raw = p.PENGGUNAAN || p.JENIS || p.PENGGUNAAN_LAHAN || p.KELAS || 'Lainnya';
  const key = normalizeLanduse(raw);
  return key ? LANDUSE_COLORS[key] : '#9da69b';
}
function styleForFeature(layer, feature) {
  const kind = layerKind(layer);
  if (kind === 'boundary') return {
    color: '#f1e7d2', weight: 2.2, opacity: .95,
    fillColor: '#f1e7d2', fillOpacity: .035, dashArray: '7 5',
    bubblingMouseEvents: false
  };
  if (kind === 'toponym') return {radius:5.6, weight:2, color:'#f5f9ff', fillColor:'#288fc5', fillOpacity:.95};
  if (kind === 'road') return {color:'#ffd38c',weight:3.1,opacity:.9,interactive:false};
  if (kind === 'znt') return {color:'#9cbbd7',weight:1,opacity:.85,fillColor:'#7090c2',fillOpacity:.12};
  if (kind === 'landuse') {
    const color = landuseColor(feature);
    return {
      color, weight: 1.05, opacity: .96,
      fillColor: color, fillOpacity: .40,
      bubblingMouseEvents: false
    };
  }
  const color = parcelColor(feature);
  return {
    color: '#f0dfc2', weight: .75, opacity: .88,
    fillColor: color, fillOpacity: .32,
    bubblingMouseEvents: false
  };
}
function getFeatureLabel(feature) {
  const p = feature.properties || {};
  return p.TOPONIM || p.NAMA_JALAN || p.NO_NIB || p.NO_HM || p.PENGGUNAAN || p.JENIS || p.ZNT || p.NAMOBJ || `Objek ${feature.id || ''}`;
}
function stopLayerEvent(e) {
  if (e && e.originalEvent) { L.DomEvent.stopPropagation(e.originalEvent); L.DomEvent.preventDefault(e.originalEvent); }
}
function initMap() {
  if (map) { setTimeout(() => map.invalidateSize(true), 100); return; }
  map = L.map('map', { center:[-7.462,110.122], zoom:15, minZoom:3, maxZoom:22, zoomControl:false, preferCanvas:true, doubleClickZoom:true });
  // Tiles pada zoom asli tidak selalu tersedia; Leaflet memperbesar tile
  // terakhir yang tersedia agar tidak menampilkan 'Map data not yet available'.
  const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxNativeZoom:19, maxZoom:22, minZoom:3, attribution:'© OpenStreetMap contributors'
  });
  const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    // Untuk cakupan Maduretno gunakan level 17 sebagai sumber maksimal.
    // Zoom 18–22 di-upscale dari level 17 alih-alih meminta tile kosong.
    maxNativeZoom:17, maxZoom:22, minZoom:3, attribution:'Tiles © Esri'
  });
  satellite.addTo(map); map._baseLayers = { osm, satellite };
  L.control.zoom({position:'bottomright'}).addTo(map); L.control.scale({position:'bottomleft', metric:true, imperial:false, maxWidth:110}).addTo(map);
  measureGroup = L.layerGroup().addTo(map);
  map.on('click', (e) => {
    if (typeof handleSpatialMapClick === 'function' && handleSpatialMapClick(e.latlng)) return;
    if (handleDigitizeMapClick(e.latlng)) return;
    if (activeTool === 'distance') addDistancePoint(e.latlng);
    else if (activeTool === 'area') setMapHint('Klik tepat pada poligon bidang untuk menghitung luasnya.');
  });
  map.on('popupopen', e => { if (e.popup && e.popup.getElement()) L.DomEvent.disableClickPropagation(e.popup.getElement()); });
  setTimeout(() => map.invalidateSize(true), 150);
}
async function loadLayerOnMap(layer) {
  if (!map || !layer.visible) return;
  try {
    if (mapLayers[layer.id]) { map.removeLayer(mapLayers[layer.id].group); delete mapLayers[layer.id]; }
    const data = await api(`/layers/${layer.id}/features?limit=10000`);
    const kind = layerKind(layer);
    const isBoundary = kind === 'boundary';
    const isRoad = kind === 'road';
    const group = L.geoJSON(data, {
      pointToLayer: (feature, latlng) => L.circleMarker(latlng, layerStyleWithOpacity(layer,feature)),
      // Batas desa merupakan overlay referensi, bukan area hit-test.
      // "fillOpacity" hampir transparan TIDAK membuat poligon click-through.
      // Menonaktifkan interaksi sejak konstruksi Leaflet mencegah batas
      // administrasi mencuri klik dari bidang persil di bawahnya.
      interactive: !(isBoundary || isRoad),
      style: feature => layerStyleWithOpacity(layer, feature),
      onEachFeature: (feature, vectorLayer) => {
        if (isBoundary || isRoad) return;
        const label = getFeatureLabel(feature);
        vectorLayer.bindTooltip(escapeHtml(label), {sticky:true, direction:'top', opacity:.94, className:'feature-tooltip'});
        vectorLayer.on('click', e => {
          stopLayerEvent(e);
          if (typeof handleSpatialMapClick === 'function' && handleSpatialMapClick(e.latlng)) return;
          if (handleDigitizeMapClick(e.latlng)) return;
          if (activeTool === 'area') { measureSelectedFeature(feature, layer, vectorLayer); return; }
          if (activeTool === 'distance') { addDistancePoint(e.latlng); return; }
          selectFeature(feature, layer, vectorLayer, e.latlng);
        });
        vectorLayer.on('mouseover', () => { if (activeTool === null && vectorLayer.setStyle) vectorLayer.setStyle({weight:2, color:'#f5f8fb', fillOpacity:.48}); });
        vectorLayer.on('mouseout', () => { if (activeTool === null && vectorLayer.setStyle) vectorLayer.setStyle(layerStyleWithOpacity(layer, feature)); });
      }
    });
    if (!layer.visible) return; // Checkbox mungkin dimatikan sewaktu permintaan API berlangsung.
    mapLayers[layer.id] = { group, layer, data };
    group.addTo(map);
    maintainMapLayerPriority();
    if (!mapHasFitted && data.features && data.features.length) {
      const bounds = group.getBounds(); if (bounds.isValid()) { map.fitBounds(bounds.pad(.08), {maxZoom:17}); mapHasFitted = true; }
    }
    renderLayersLegend();
  } catch (err) { showToast(`Layer ${layer.name}: ${err.message}`, true); }
}
// Renderer Leaflet Canvas dipakai bersama agar poligon di satu area bisa
// dipilih berdasarkan urutan. Layer penggunaan lahan di bawah, persil di
// atasnya, dan garis batas desa paling atas tetapi tidak interaktif.
// Ini juga menjaga urutan saat pengguna menyalakan layer satu per satu.
function maintainMapLayerPriority() {
  if (!map) return;
  for (const kind of ['znt', 'landuse', 'parcel', 'road', 'boundary', 'toponym']) {
    Object.values(mapLayers).forEach(({group, layer}) => {
      if (layerKind(layer) !== kind || !map.hasLayer(group)) return;
      group.eachLayer(vector => {
        if (typeof vector.bringToFront === 'function') vector.bringToFront();
      });
    });
  }
}
async function refreshVisibleLayers(fit = false) {
  if (fit) mapHasFitted = false;
  for (const [id, item] of Object.entries(mapLayers)) {
    if (!layers.some(layer => Number(layer.id) === Number(id) && layer.visible)) {
      map.removeLayer(item.group); delete mapLayers[id];
    }
  }
  const ordered = [...layers].sort((a,b) => ({znt:0,landuse:1,parcel:2,road:3,boundary:4,toponym:5}[layerKind(a)] - {znt:0,landuse:1,parcel:2,road:3,boundary:4,toponym:5}[layerKind(b)]));
  for (const layer of ordered) if (layer.visible) await loadLayerOnMap(layer);
  renderLayersLegend();
}
function renderLayersLegend() {
  const existing = $('#mapLegend');
  if (existing) existing.remove();
  // Simbologi hanya berasal dari layer dengan centang aktif.
  const visible = layers.filter(layer => layer.visible);
  const digitized = typeof digitizeFeatures !== 'undefined' ? digitizeFeatures : [];
  if ((!visible.length && !digitized.length && !(typeof spatialAnalysisResult !== 'undefined' && spatialAnalysisResult?.returned)) || !$('#appView').classList.contains('is-visible')) return;
  const legend = document.createElement('div');
  legend.id = 'mapLegend';
  legend.className = 'map-legend-floating';
  const rows = visible.map(layer => {
    const kind = layerKind(layer);
    if (kind === 'parcel') return `<div class="legend-layer"><div class="legend-layer-title"><i class="parcel-palette" style="background:${layerSwatch(layer)}"></i><span>${escapeHtml(cleanDisplayName(layer.name))}</span></div><p>Warna berbeda untuk setiap bidang persil.</p></div>`;
    if (kind === 'landuse') return `<div class="legend-layer"><div class="legend-layer-title"><i class="parcel-palette" style="background:${layerSwatch(layer)}"></i><span>${escapeHtml(cleanDisplayName(layer.name))}</span></div><div class="legend-grid">${Object.entries(LANDUSE_COLORS).map(([name,color])=>`<span><i style="background:${color}"></i>${escapeHtml(name)}</span>`).join('')}</div></div>`;
    const label = {toponym:'Titik lokasi dan fasilitas',road:'Ruas jalan',znt:'Zona nilai tanah',boundary:'Batas administrasi'}[kind] || 'Referensi';
    return `<div class="legend-layer"><div class="legend-layer-title"><i class="boundary-swatch" style="border-color:${layerSwatch(layer)}"></i><span>${escapeHtml(cleanDisplayName(layer.name))}</span></div><p>${label}</p></div>`;
  });
  if (digitized.length) rows.push(`<div class="legend-layer"><div class="legend-layer-title"><i class="digitize-legend-swatch"></i><span>Hasil digitasi (${digitized.length} objek)</span></div><p>Titik, garis, dan poligon hasil gambar sendiri.</p></div>`);
  if (typeof spatialAnalysisResult !== 'undefined' && spatialAnalysisResult?.returned) {
    rows.push(`<div class="legend-layer"><div class="legend-layer-title"><span>Hasil analisis spasial</span></div><div class="legend-grid">${Object.entries(spatialAnalysisResult.counts||{}).map(([band,n])=>`<span><i style="background:${(typeof spatialClassColor==='function'?spatialClassColor(band):SPATIAL_CLASS_COLORS[band]||'#73afd4')}"></i>${escapeHtml(typeof spatialClassLabel==='function'?spatialClassLabel(band):SPATIAL_BANDS[band]||band)} (${n})</span>`).join('')}</div></div>`);
  }
  legend.innerHTML = `<details ${legendExpanded ? 'open' : ''}><summary><span>Legenda layer aktif</span><small>${visible.length + (digitized.length ? 1 : 0) + ((typeof spatialAnalysisResult !== 'undefined' && spatialAnalysisResult?.returned)?1:0)} layer</small><b aria-hidden="true">⌄</b></summary><div class="legend-content">${rows.join('')}</div></details>`;
  legend.querySelector('details').addEventListener('toggle', e => { legendExpanded = e.target.open; });
  $('.map-workspace').appendChild(legend);
}
function formatArea(value) {
  const n = Number(value || 0); if (!Number.isFinite(n) || n <= 0) return '—';
  const m2 = `${n.toLocaleString('id-ID',{maximumFractionDigits:2})} m²`;
  return n >= 10000 ? `${m2} · ${(n/10000).toLocaleString('id-ID',{maximumFractionDigits:4})} ha` : m2;
}
function formatDistance(meters) { return meters >= 1000 ? `${(meters/1000).toLocaleString('id-ID',{maximumFractionDigits:3})} km` : `${meters.toLocaleString('id-ID',{maximumFractionDigits:2})} m`; }
function popupHtml(feature, layer) {
  const p=feature.properties || {}, kind=layerKind(layer);
  const row=(label,value)=>`<div class="popup-row"><span>${escapeHtml(label)}</span><b>${escapeHtml(value == null || value === '' ? '—' : value)}</b></div>`;
  const list=[];
  const title = kind==='toponym' ? (p.TOPONIM || 'Tempat') : kind==='parcel' ? (`Persil ${p.NO_NIB || feature.id}`) : getFeatureLabel(feature);
  if (kind === 'parcel') {
    list.push(row('Nomor hak',p.NO_HM),row('Nomor bidang',p.NO_NIB),row('Status hak',p.TIPE_HAK),row('Luas hak tercatat',p.LUAS_HAK ? `${Number(p.LUAS_HAK).toLocaleString('id-ID')} m²` : '—'),row('Luas geometri',formatArea(p._area_m2)));
  } else if (kind === 'toponym') {
    list.push(row('Kategori',p.JNS),row('Kegiatan',p.KEG));
  } else if (kind === 'landuse') {
    list.push(row('Penggunaan',p.PENGGUNAAN || p.JENIS),row('Luas',formatArea(p._area_m2)));
  } else if (kind === 'znt') {
    list.push(row('Kelas nilai tanah',p.ZNT),row('Luas',formatArea(p._area_m2)));
  } else {
    Object.entries(p).filter(([key])=>key!=='id'&&!key.startsWith('_')&&key.toLowerCase()!=='sumber').slice(0,5).forEach(([key,value])=>list.push(row(key,value)));
  }
  const actions=[];
  if (kind==='parcel' && roleCanEdit() && String(layer.source_name || '').toLowerCase().includes('data persil hak milik')) {
    actions.push(`<button type="button" class="popup-edit" data-edit-parcel="${Number(feature.id)}">Ubah nomor hak dan NIB</button>`);
  }
  if (kind==='toponym') actions.push(`<button type="button" class="popup-edit" data-route-destination="${Number(feature.id)}">↗ Petunjuk arah ke lokasi</button>`);
  return `<div class="popup-heading">${escapeHtml(title)}</div><div class="popup-sub">${escapeHtml(cleanDisplayName(layer.name))}</div><div class="popup-attrs">${list.join('')}</div>${actions.join('')}`;
}
function showFeatureDetail(feature, layer, vectorLayer, latlng) {
  if (selectedLeafletLayer && selectedLeafletLayer !== vectorLayer && selectedLeafletLayer.feature && selectedLeafletLayer.setStyle) {
    const previous=layers.find(x=>Number(x.id)===Number(selectedLeafletLayer._terralokaLayerId));
    if (previous) selectedLeafletLayer.setStyle(layerStyleWithOpacity(previous,selectedLeafletLayer.feature));
  }
  selectedFeature=feature; selectedLeafletLayer=vectorLayer;
  vectorLayer._terralokaLayerId=layer.id;
  if (vectorLayer.setStyle) vectorLayer.setStyle({color:'#fff',weight:2.5,fillOpacity:.58});
  const anchor = latlng || (vectorLayer.getLatLng?.() || vectorLayer.getBounds?.().getCenter());
  vectorLayer.bindPopup(popupHtml(feature,layer),{maxWidth:360,minWidth:255,autoPan:true,className:'terraloka-feature-popup'});
  vectorLayer.openPopup(anchor);
  setMapHint('Informasi objek ditampilkan dalam pop-up pada peta.',1800);
}
function selectFeature(feature, layer, vectorLayer, latlng) { showFeatureDetail(feature, layer, vectorLayer, latlng); }
function measureSelectedFeature(feature, layer, vectorLayer) {
  stopMeasureMode();
  const area = Number(feature.properties?._area_m2 || 0);
  if (selectedLeafletLayer && selectedLeafletLayer !== vectorLayer && selectedLeafletLayer.feature && selectedLeafletLayer.setStyle) {
    const prevLayer = layers.find(x => Number(x.id) === Number(selectedLeafletLayer._terralokaLayerId));
    if (prevLayer) selectedLeafletLayer.setStyle(layerStyleWithOpacity(prevLayer, selectedLeafletLayer.feature));
  }
  selectedLeafletLayer = vectorLayer; selectedFeature = feature; vectorLayer._terralokaLayerId = layer.id; vectorLayer.setStyle({color:'#fff',weight:3,fillOpacity:.65});
  $('#measureReadout').innerHTML = `<span>PENGUKURAN SELESAI · LUAS BIDANG</span><strong>${formatArea(area)}</strong><small>${escapeHtml(getFeatureLabel(feature))} · satu kali klik</small>`;

  // Hasil ukur tetap di panel pengukuran, atribut tampil di pop-up peta.
  const center = vectorLayer.getLatLng?.() || vectorLayer.getBounds?.().getCenter();
  showFeatureDetail(feature,layer,vectorLayer,center);
  setMapHint('Pengukuran selesai. Luas dihitung dari geometri.', 2600);
}
function beginMeasure(tool) {
  if (!hasCapability('measure')) return showToast('Akun ini tidak memiliki akses pengukuran.', true);
  stopDigitizeMode();
  clearMeasure(false); activeTool = tool;
  $$('.map-tool').forEach(button => button.classList.toggle('active', button.dataset.tool === tool));
  if (map) { map.closePopup(); map.getContainer().classList.add('measure-mode'); }
  if (tool === 'area') {
    $('#measureReadout').innerHTML = '<span>MODE UKUR LUAS BIDANG</span><strong>Klik satu poligon tanah</strong><small>Luas akan dihitung otomatis. Tidak perlu menggambar titik.</small>';
    setMapHint('Klik satu kali pada bidang tanah atau poligon penggunaan lahan.');
  } else {
    $('#measureReadout').innerHTML = '<span>MODE UKUR JARAK</span><strong>Pilih minimal dua titik</strong><small>Klik titik awal dan titik berikutnya, lalu tekan Selesaikan.</small>';
    $('#finishMeasure').disabled = false;
    map.doubleClickZoom.disable(); setMapHint('Klik beberapa titik pada peta untuk mengukur jarak.');
  }
}
function stopMeasureMode() {
  activeTool = null; $$('.map-tool').forEach(button => button.classList.remove('active'));
  if (map) { map.getContainer().classList.remove('measure-mode'); map.doubleClickZoom.enable(); }
  $('#finishMeasure').disabled = true;
}
function addDistancePoint(latlng) {
  if (activeTool !== 'distance') return;
  measurePoints.push(latlng); measureGroup.clearLayers();
  measurePoints.forEach(point => L.circleMarker(point,{radius:4,color:'#fff',weight:1.5,fillColor:'#e45c2b',fillOpacity:1}).addTo(measureGroup));
  if (measurePoints.length > 1) {
    L.polyline(measurePoints,{color:'#f17a43',weight:3,dashArray:'7 6'}).addTo(measureGroup);
    const distance = measurePoints.slice(1).reduce((total,point,index)=>total+point.distanceTo(measurePoints[index]),0);
    $('#measureReadout').innerHTML = `<span>PENGUKURAN JARAK SEMENTARA</span><strong>${formatDistance(distance)}</strong><small>${measurePoints.length} titik · tekan Selesaikan untuk mengakhiri.</small>`;
  } else $('#measureReadout').innerHTML = '<span>MODE UKUR JARAK</span><strong>Titik pertama tersimpan</strong><small>Klik titik berikutnya.</small>';
}
function finishMeasure() {
  if (activeTool !== 'distance' || measurePoints.length < 2) return;
  const distance = measurePoints.slice(1).reduce((total,point,index)=>total+point.distanceTo(measurePoints[index]),0);
  stopMeasureMode(); $('#measureReadout').innerHTML = `<span>PENGUKURAN SELESAI · JARAK</span><strong>${formatDistance(distance)}</strong><small>${measurePoints.length} titik · tekan Hapus untuk mengulang.</small>`;
  setMapHint('Pengukuran jarak selesai.', 2200);
}
function clearMeasure(resetText = true) {
  measurePoints = []; if (measureGroup) measureGroup.clearLayers(); stopMeasureMode();

  if (resetText) $('#measureReadout').innerHTML = '<span>HASIL PENGUKURAN</span><strong>Belum ada pengukuran</strong><small>Aktifkan alat, lalu pilih bidang pada peta.</small>';
}
function setMapHint(text, duration = 0) {
  const el = $('#mapHint'); el.textContent = text; el.classList.add('show');
  clearTimeout(el._timer); if (duration) el._timer = setTimeout(()=>el.classList.remove('show'),duration);
}
function closeTable() { /* Tabel atribut tidak digunakan pada versi ini. */ }
function focusFeatureById(id, layerId) {
  const item = mapLayers[layerId]; if (!item) return;
  const found = item.data.features.find(feature=>Number(feature.id)===id); if (!found) return;
  const temp = L.geoJSON(found); const bounds = temp.getBounds(); if (bounds.isValid()) map.fitBounds(bounds.pad(.5),{maxZoom:19});
  const vector = findVectorLayer(item.group,id); if (vector) selectFeature(found,item.layer,vector,bounds.getCenter());
  closeTable();
}
function findVectorLayer(group,id) { let found=null; group.eachLayer(layer=>{if(layer.feature && Number(layer.feature.id)===Number(id)) found=layer;}); return found; }
async function downloadLayer(format) {
  if (!hasCapability('export')) return showToast('Akun ini tidak memiliki akses unduh data.', true);
  if (!selectedLayerId) return showToast('Pilih layer terlebih dahulu.',true);
  try {
    const downloadName = ($('#downloadLayerName')?.value || '').trim();
    const params = new URLSearchParams({format,download_name:downloadName});
    const response = await fetch(`${API}/layers/${selectedLayerId}/export?${params}`,{headers:{Authorization:`Bearer ${token}`}});
    if (!response.ok) { const body=await response.json().catch(()=>({})); throw new Error(body.detail || 'Ekspor data gagal.'); }
    const blob = await response.blob(); const disposition = response.headers.get('content-disposition') || ''; const match = disposition.match(/filename="?([^";]+)"?/i);
    const filename = match ? match[1] : `data-persil.${format}`; const url = URL.createObjectURL(blob); const a=document.createElement('a'); a.href=url; a.download=filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url),10000);
    $('#exportMenu').classList.remove('show'); showToast('Data berhasil diunduh.');
  } catch (err) { showToast(err.message,true); }
}
async function uploadLayer(event) {
  event.preventDefault(); if (!roleCanEdit()) return;
  const button=$('#uploadSubmit'), error=$('#uploadError'); error.classList.remove('show'); error.textContent=''; button.disabled=true; button.textContent='Mengimpor...';
  const file=$('#spatialFile').files[0]; if (!file) { button.disabled=false; button.innerHTML='Impor layer <span>↗</span>'; return; }
  const form=new FormData(); form.append('file',file); form.append('layer_name',$('#layerNameInput').value.trim());
  try { const result=await api('/layers/upload',{method:'POST',body:form}); $('#uploadForm').reset(); closeModal('uploadModal'); await loadLayers(); await refreshVisibleLayers(false); const added=layers.find(x=>Number(x.id)===Number(result.id)); if(added){added.visible=true;selectedLayerId=Number(added.id);renderLayers();await loadLayerOnMap(added);} showToast(`${result.message} (${Number(result.feature_count).toLocaleString('id-ID')} fitur).`); }
  catch(err){error.textContent=err.message;error.classList.add('show');}
  finally{button.disabled=false;button.innerHTML='Impor layer <span>↗</span>';}
}
function showModal(id){$('#'+id).classList.add('show');}
function closeModal(id){$('#'+id).classList.remove('show');}
async function openUsers(){if(!roleCanManageUsers())return;showModal('usersModal');await loadUsers();}
async function loadUsers(){try{const users=await api('/users');$('#usersList').innerHTML=users.map(user=>`<div class="user-row"><span class="user-avatar">${escapeHtml(initials(user.name))}</span><span class="user-row-info"><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.email)}</small></span><span class="role-chip">${escapeHtml(ROLE_LABELS[user.role]||user.role)}</span>${user.role!=='superadmin'?`<button class="user-delete" data-delete-user="${user.id}" title="Hapus pengguna">×</button>`:''}</div>`).join('');$$('[data-delete-user]').forEach(button=>button.addEventListener('click',async()=>{if(!confirm('Hapus akun pengguna ini?'))return;try{await api(`/users/${button.dataset.deleteUser}`,{method:'DELETE'});await loadUsers();showToast('Akun pengguna dihapus.');}catch(err){showToast(err.message,true);}}));}catch(err){$('#usersList').textContent=err.message;}}
async function createUser(event){event.preventDefault();if(!roleCanManageUsers())return showToast('Hanya superadmin yang dapat mengelola akun.',true);const error=$('#userFormError');error.classList.remove('show');try{await api('/users',{method:'POST',body:JSON.stringify({name:$('#newUserName').value.trim(),email:$('#newUserEmail').value.trim(),password:$('#newUserPassword').value,role:$('#newUserRole').value})});$('#createUserForm').reset();await loadUsers();showToast('Akun baru berhasil dibuat.');}catch(err){error.textContent=err.message;error.classList.add('show');}}
async function runSearch() {
  if (!hasCapability('search')) return;
  const input=$('#globalSearch'); const q=input.value.trim(); const box=$('#searchResults'); if(q.length<2){box.classList.remove('show');return;}
  try {const data=await api(`/search?q=${encodeURIComponent(q)}`);box.innerHTML=(data.results||[]).length?(data.results||[]).map(item=>{const p=item.properties||{};const label=p.TOPONIM||p.NO_NIB||p.NO_HM||p.NAMOBJ||p.PENGGUNAAN||`Objek ${item.id}`;const detail=Object.entries(p).filter(([k])=>!k.startsWith('_')).slice(0,2).map(([k,v])=>`${k}: ${v??'—'}`).join(' · ');return `<button class="search-result" data-search-id="${item.id}" data-layer-id="${item.layer_id}" data-lat="${item.geometry?.coordinates?.[1]??''}" data-lng="${item.geometry?.coordinates?.[0]??''}"><b>${escapeHtml(label)}</b><small>${escapeHtml(item.layer_name)} · ${escapeHtml(detail)}</small></button>`;}).join(''):'<div class="search-result"><small>Tidak ada hasil yang cocok.</small></div>';
    $$('.search-result[data-search-id]').forEach(button=>button.addEventListener('click',()=>{const lat=Number(button.dataset.lat),lng=Number(button.dataset.lng);if(Number.isFinite(lat)&&Number.isFinite(lng))map.flyTo([lat,lng],19,{duration:1.2});box.classList.remove('show');input.value='';showToast('Lokasi hasil pencarian ditampilkan.');}));box.classList.add('show');
  }catch(err){box.innerHTML=`<div class="search-result"><small>${escapeHtml(err.message)}</small></div>`;box.classList.add('show');}
}
function setBasemap(name){if(!map)return;Object.entries(map._baseLayers).forEach(([key,layer])=>{if(map.hasLayer(layer))map.removeLayer(layer);});map._baseLayers[name].addTo(map);$$('.basemap-option').forEach(button=>button.classList.toggle('active',button.dataset.basemap===name));}
function bindEvents(){
  ['navLogin'].forEach(id=>$('#'+id).addEventListener('click',showLogin));
  ['navExplore','heroStart'].forEach(id=>$('#'+id).addEventListener('click',showLogin));
  $('#loginHome').addEventListener('click',e=>{e.preventDefault();showHome();});$('#backHome').addEventListener('click',showHome);
  $('#loginForm').addEventListener('submit', handleLogin);
  $('#registerForm').addEventListener('submit', handleRegister);
  $('#showLoginTab').addEventListener('click', () => setAuthMode('login'));
  $('#showRegisterTab').addEventListener('click', () => setAuthMode('register'));
  [['#togglePassword','#loginPassword'], ['#toggleRegisterPassword','#registerPassword']].forEach(([btn, field]) => {
    $(btn).addEventListener('click', () => {
      const input = $(field), showing = input.type === 'password';
      input.type = showing ? 'text' : 'password';
      $(btn).textContent = showing ? 'Tutup' : 'Lihat';
      $(btn).setAttribute('aria-label', showing ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi');
    });
  });
  $('#logoutButton').addEventListener('click',()=>logout(true));$('#appHome').addEventListener('click',e=>{e.preventDefault();showHome();});
  $('#uploadButton').addEventListener('click',()=>showModal('uploadModal'));$('#uploadForm').addEventListener('submit',uploadLayer);
  $('#exportButton').addEventListener('click',()=>$('#exportMenu').classList.toggle('show'));
  $$('[data-export]').forEach(button=>button.addEventListener('click',()=>downloadLayer(button.dataset.export)));
  document.addEventListener('click',event=>{if(!event.target.closest('.export-wrap'))$('#exportMenu').classList.remove('show');if(!event.target.closest('.global-search'))$('#searchResults').classList.remove('show');});
  $$('[data-close-modal]').forEach(button=>button.addEventListener('click',()=>closeModal(button.dataset.closeModal)));
  $$('.modal-backdrop').forEach(modal=>modal.addEventListener('click',event=>{if(event.target===modal)modal.classList.remove('show');}));
  $('#usersButton').addEventListener('click',openUsers);$('#createUserForm').addEventListener('submit',createUser);
  $('#refreshLayers').addEventListener('click',async()=>{await loadLayers();await refreshVisibleLayers(false);showToast('Daftar layer diperbarui.');});
  $('#layerSearch').addEventListener('input',event=>{layerSearchText=event.target.value.trim();renderLayers();});
  $('#layersShowAll').addEventListener('click',()=>setAllLayerVisibility(true));
  $('#layersHideAll').addEventListener('click',()=>setAllLayerVisibility(false));
  $$('.basemap-option').forEach(button=>button.addEventListener('click',()=>setBasemap(button.dataset.basemap)));
  $$('.map-tool').forEach(button=>button.addEventListener('click',()=>beginMeasure(button.dataset.tool)));
  $('#finishMeasure').addEventListener('click',finishMeasure);$('#clearMeasure').addEventListener('click',()=>clearMeasure(true));
  $('#zoomToData').addEventListener('click',()=>{const all=[];Object.values(mapLayers).forEach(item=>{const b=item.group.getBounds();if(b.isValid())all.push(b);});if(all.length){const bounds=all.reduce((a,b)=>a.extend(b),L.latLngBounds(all[0]));map.fitBounds(bounds.pad(.08));}});
  $('#locateMe').addEventListener('click',()=>{if(!navigator.geolocation)return showToast('Peramban tidak mendukung lokasi.',true);navigator.geolocation.getCurrentPosition(pos=>map.setView([pos.coords.latitude,pos.coords.longitude],17),()=>showToast('Lokasi tidak dapat diakses. Periksa izin peramban.',true));});
  $('#collapseLeft').addEventListener('click',()=>$('.map-workspace').classList.add('panel-left-hidden'));
  $('#reopenLeft').addEventListener('click',()=>{
    const workspace=$('.map-workspace');
    workspace.classList.remove('panel-left-hidden','mobile-detail-open');
    if(window.matchMedia('(max-width: 1120px)').matches) workspace.classList.add('panel-right-hidden');
  });
  $('#globalSearch').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(runSearch,350);});$('#globalSearch').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();runSearch();}});
  $('#mobileNavToggle').addEventListener('click',()=>$('.home-nav').classList.toggle('mobile-open'));
  document.addEventListener('click', e => { if (typeof handleSpatialAction === 'function') handleSpatialAction(e); });
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){ $$('.modal-backdrop.show').forEach(el=>el.classList.remove('show')); closeTable(); $('#searchResults').classList.remove('show'); if (typeof digitizeMode !== 'undefined' && digitizeMode) stopDigitizeMode(); } if(e.target.matches('input,textarea,select'))return; if(e.key.toLowerCase()==='a'&&$('#appView').classList.contains('is-visible'))beginMeasure('area');if(e.key.toLowerCase()==='d'&&$('#appView').classList.contains('is-visible'))beginMeasure('distance');});
}

bindEvents();
restoreSession();
