'use strict';

/*
 * Terraloka — Digitasi spasial.
 * Objek baru hanya berupa draft milik akun di browser; data PostGIS tidak diubah.
 * GeoJSON/KML dihasilkan di client; SHP ZIP dikonversi oleh endpoint terautentikasi.
 */
const DIGITIZE_STORE_PREFIX = 'terraloka_digitasi_v1_user_';
const DIGITIZE_MAX_FEATURES = 1000;
const DIGITIZE_MAX_VERTICES = 500;
const DIGITIZE_COLORS = { point: '#7bd5e7', line: '#ffc078', polygon: '#50d6aa' };
let digitizeFeatures = [];
let digitizeMode = null;
let digitizeDraft = [];
let digitizeCursor = null;
let digitizeSelectedId = null;
let digitizeGroup = null;
let digitizeDraftGroup = null;
let digitizeHandleGroup = null;
let digitizeMapBound = false;
let digitizeStorageKey = '';

function digitizeTypeLabel(type) {
  return ({Point:'Titik',LineString:'Garis',Polygon:'Poligon'})[type] || 'Objek';
}
function digitizeTypeStyle(type, selected) {
  const color = DIGITIZE_COLORS[type === 'Point' ? 'point' : type === 'LineString' ? 'line' : 'polygon'];
  return { color: selected ? '#ffffff' : color, weight: selected ? 4 : 3,
    opacity: 1, fillColor: color, fillOpacity: selected ? .48 : .24,
    dashArray: type === 'LineString' ? '9 4' : undefined,
    bubblingMouseEvents: false, pane: 'terralokaDigitizePane' };
}
function digitizeStorageForUser() {
  return currentUser?.id ? `${DIGITIZE_STORE_PREFIX}${currentUser.id}` : '';
}
function digitizeSafeGeometry(geometry) {
  if (!geometry || !['Point','LineString','Polygon'].includes(geometry.type)) return false;
  const pts = geometry.type === 'Point' ? [geometry.coordinates]
    : geometry.type === 'LineString' ? geometry.coordinates
    : Array.isArray(geometry.coordinates) && geometry.coordinates.length === 1 ? geometry.coordinates[0] : [];
  if (!Array.isArray(pts) || pts.length === 0 || pts.length > DIGITIZE_MAX_VERTICES + 1) return false;
  return pts.every(p => Array.isArray(p) && p.length >= 2 && p.slice(0,2).every(Number.isFinite)
    && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90);
}
function digitizeSanitizeFeature(item) {
  if (!item || item.type !== 'Feature' || !digitizeSafeGeometry(item.geometry)) return null;
  const props = item.properties && typeof item.properties === 'object' ? item.properties : {};
  return { type:'Feature', id:String(item.id || digitizeGenerateId()),
    properties:{nama:String(props.nama || '').slice(0,100), keterangan:String(props.keterangan || '').slice(0,500),
      jenis:digitizeTypeLabel(item.geometry.type), dibuat_pada:String(props.dibuat_pada || new Date().toISOString()).slice(0,40)},
    geometry:JSON.parse(JSON.stringify(item.geometry)) };
}
function digitizeLoadForAccount() {
  digitizeStorageKey = digitizeStorageForUser();
  digitizeFeatures = [];
  if (!digitizeStorageKey || !hasCapability('digitize')) return;
  try {
    const raw = JSON.parse(localStorage.getItem(digitizeStorageKey) || '[]');
    if (Array.isArray(raw)) digitizeFeatures = raw.slice(0,DIGITIZE_MAX_FEATURES).map(digitizeSanitizeFeature).filter(Boolean);
  } catch (err) {
    showToast('Draf digitasi yang tersimpan tidak dapat dibaca. Data lama tidak ditimpa.', true);
  }
}
function digitizePersist() {
  if (!digitizeStorageKey || !hasCapability('digitize')) return;
  try {
    localStorage.setItem(digitizeStorageKey, JSON.stringify(digitizeFeatures));
  } catch (err) { showToast('Penyimpanan browser penuh. Unduh GeoJSON untuk mengamankan hasil digitasi.', true); }
}
function digitizeGenerateId() {
  return `dg-${Date.now()}-${Math.random().toString(36).slice(2,9)}`;
}
function initDigitasi() {
  if (!map) return;
  // Bersihkan lapisan sesi sebelumnya, namun jangan menghapus hasil tersimpan milik pengguna lain.
  if (digitizeGroup) digitizeGroup.clearLayers();
  if (digitizeDraftGroup) digitizeDraftGroup.clearLayers();
  if (digitizeHandleGroup) digitizeHandleGroup.clearLayers();
  digitizeMode = null;
  digitizeDraft = [];
  digitizeCursor = null;
  digitizeSelectedId = null;
  if (!map.getPane('terralokaDigitizePane')) {
    const pane = map.createPane('terralokaDigitizePane');
    pane.style.zIndex = '455';
    pane.style.pointerEvents = 'none';
  }
  if (!digitizeGroup) digitizeGroup = L.layerGroup().addTo(map);
  if (!digitizeDraftGroup) digitizeDraftGroup = L.layerGroup().addTo(map);
  if (!digitizeHandleGroup) digitizeHandleGroup = L.layerGroup().addTo(map);
  if (!digitizeMapBound) {
    map.on('mousemove', event => {
      if ((digitizeMode === 'line' || digitizeMode === 'polygon') && digitizeDraft.length) {
        digitizeCursor = event.latlng;
        digitizeDrawPreview();
      }
    });
    digitizeMapBound = true;
  }
  digitizeLoadForAccount();
  $('#digitizeName').value = '';
  $('#digitizeDescription').value = '';
  digitizeRender();
}
function resetDigitasiSession() {
  digitizeMode = null; digitizeDraft = []; digitizeCursor = null;
  digitizeSelectedId = null; digitizeFeatures = []; digitizeStorageKey = '';
  digitizeGroup?.clearLayers();
  digitizeDraftGroup?.clearLayers();
  digitizeHandleGroup?.clearLayers();
  $('#digitizeMapBar').hidden = true;
  if (map) {
    map.getContainer().classList.remove('digitize-map-active');
    const pane = map.getPane('terralokaDigitizePane');
    if (pane) pane.style.pointerEvents = 'none';
  }
}
function digitizeModeMessage() {
  if (digitizeMode === 'point') return 'Klik satu lokasi pada peta untuk membuat titik.';
  if (digitizeMode === 'line') return `Digitasi garis: ${digitizeDraft.length} titik. Klik minimal 2 titik, kemudian Selesaikan.`;
  if (digitizeMode === 'polygon') return `Digitasi poligon: ${digitizeDraft.length} titik. Klik minimal 3 titik, kemudian Selesaikan.`;
  if (digitizeMode === 'edit') return digitizeSelectedId
    ? 'Tarik simpul berwarna putih untuk mengubah bentuk objek. Pilih Selesaikan setelah selesai.'
    : 'Pilih objek dari peta atau daftar, kemudian geser simpul untuk mengedit.';
  return digitizeSelectedId ? 'Objek terpilih. Edit simpul atau simpan perubahan atribut.'
    : 'Pilih alat untuk mulai menggambar.';
}
function digitizeCanFinish() {
  return (digitizeMode === 'line' && digitizeDraft.length >= 2)
    || (digitizeMode === 'polygon' && digitizeDraft.length >= 3)
    || digitizeMode === 'edit';
}
function digitizeRender() {
  if (!$('#digitizeDetails')) return;
  // Saat tidak sedang mengedit hasil digitasi, canvas layer digitasi tidak
  // boleh menutupi event klik persil. Pilih hasil dari daftar untuk mengedit.
  const digitizePane = map?.getPane('terralokaDigitizePane');
  if (digitizePane) digitizePane.style.pointerEvents = digitizeMode === 'edit' ? 'auto' : 'none';
  const count = digitizeFeatures.length;
  $('#digitizeCountBadge').textContent = count.toLocaleString('id-ID');
  $('#digitizeCountText').textContent = `${count.toLocaleString('id-ID')} objek`;
  $('#digitizeStatus').textContent = digitizeModeMessage();
  $$('.digitize-tool').forEach(button => {
    const isActive = button.dataset.digitizeTool === digitizeMode;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
  });
  const canFinish = digitizeCanFinish();
  $('#digitizeUndo').disabled = digitizeDraft.length === 0;
  $('#digitizeFinish').disabled = !canFinish;
  $('#digitizeCancel').disabled = !digitizeMode;
  $('#digitizeDeleteSelected').disabled = !digitizeSelectedId;
  $('#digitizeClearAll').disabled = count === 0;
  $('#digitizeSaveAttributes').disabled = !digitizeSelectedId;
  $$('[data-digitize-export]').forEach(button => {button.disabled = count === 0;});
  const list = $('#digitizeObjectList');
  if (!count) {
    list.innerHTML = '<p>Belum ada objek yang didigitasi.</p>';
  } else {
    list.innerHTML = [...digitizeFeatures].reverse().map(feature => {
      const chosen = feature.id === digitizeSelectedId;
      const geometry = feature.geometry.type;
      const label = feature.properties.nama || `${digitizeTypeLabel(geometry)} tanpa nama`;
      return `<button type="button" class="digitize-object ${chosen ? 'is-selected' : ''}" data-digitize-feature="${escapeHtml(feature.id)}"><span class="digitize-object-dot digitize-${geometry.toLowerCase()}"></span><span><strong>${escapeHtml(label)}</strong><small>${escapeHtml(digitizeTypeLabel(geometry))}</small></span><b aria-hidden="true">⌖</b></button>`;
    }).join('');
    $$('[data-digitize-feature]').forEach(button => button.addEventListener('click', () => {
      digitizeSelectFeature(button.dataset.digitizeFeature, true);
    }));
  }
  const bar = $('#digitizeMapBar');
  bar.hidden = !digitizeMode;
  $('#digitizeMapStatus').textContent = digitizeModeMessage();
  $('#digitizeMapUndo').disabled = digitizeDraft.length === 0;
  $('#digitizeMapFinish').disabled = !canFinish;
  digitizeRenderMap();
  renderLayersLegend();
}
function digitizeRenderMap() {
  if (!map || !digitizeGroup) return;
  digitizeGroup.clearLayers();
  for (const feature of digitizeFeatures) {
    const selected = feature.id === digitizeSelectedId;
    const layer = L.geoJSON(feature, {
      pane:'terralokaDigitizePane',
      interactive: digitizeMode === 'edit',
      style:() => digitizeTypeStyle(feature.geometry.type, selected),
      pointToLayer:(item,latlng) => L.circleMarker(latlng, {
        ...digitizeTypeStyle('Point', selected), radius:selected ? 9 : 7,
        fillOpacity:1, weight:selected ? 3 : 2
      })
    });
    layer.eachLayer(vector => {
      vector.bindTooltip(escapeHtml(feature.properties.nama || digitizeTypeLabel(feature.geometry.type)), {
        sticky:true, direction:'top', className:'feature-tooltip'
      });
      if (digitizeMode === 'edit') {
        vector.on('click', event => {
          if (event.originalEvent) L.DomEvent.stop(event.originalEvent);
          digitizeSelectFeature(feature.id, false);
        });
      }
    });
    layer.addTo(digitizeGroup);
  }
  digitizeDrawPreview();
  digitizeRenderHandles();
}
function digitizeDrawPreview() {
  if (!digitizeDraftGroup || !map) return;
  digitizeDraftGroup.clearLayers();
  if (!digitizeDraft.length) return;
  const stroke = { color:'#8bd9f6', weight:3, dashArray:'6 5', opacity:1,
    pane:'terralokaDigitizePane', interactive:false };
  for (const point of digitizeDraft) {
    L.circleMarker(point,{pane:'terralokaDigitizePane',radius:5,weight:2,color:'#f0faff',
      fillColor:'#288cc4',fillOpacity:1,interactive:false}).addTo(digitizeDraftGroup);
  }
  const extended = digitizeCursor ? [...digitizeDraft, digitizeCursor] : digitizeDraft;
  if (digitizeMode === 'polygon' && extended.length >= 3) {
    L.polygon(extended,{ ...stroke, fillColor:'#65d8ad', fillOpacity:.17 }).addTo(digitizeDraftGroup);
  } else if (extended.length >= 2) {
    L.polyline(extended,stroke).addTo(digitizeDraftGroup);
  }
}
function digitizeRenderHandles() {
  if (!digitizeHandleGroup || !map) return;
  digitizeHandleGroup.clearLayers();
  if (digitizeMode !== 'edit' || !digitizeSelectedId) return;
  const feature = digitizeFeatures.find(item => item.id === digitizeSelectedId);
  if (!feature) return;
  const type = feature.geometry.type;
  const coords = type === 'Point' ? [feature.geometry.coordinates]
    : type === 'LineString' ? feature.geometry.coordinates
    : feature.geometry.coordinates[0].slice(0,-1);
  coords.forEach((coordinate,index) => {
    const handle = L.marker([coordinate[1],coordinate[0]], {
      draggable:true, autoPan:true,
      icon:L.divIcon({className:'digitize-vertex-icon',html:'<span></span>',iconSize:[18,18],iconAnchor:[9,9]})
    });
    handle.on('click',event => {if(event.originalEvent)L.DomEvent.stop(event.originalEvent);});
    handle.on('dragend',event => digitizeMoveVertex(feature.id,index,event.target.getLatLng()));
    handle.addTo(digitizeHandleGroup);
  });
}
function digitizeSelectFeature(id, zoom = false) {
  if (digitizeDraft.length && ['line','polygon'].includes(digitizeMode)) {
    return showToast('Selesaikan atau batalkan gambar yang sedang dibuat dahulu.',true);
  }
  const feature = digitizeFeatures.find(item => item.id === id);
  if (!feature) return;
  digitizeSelectedId = id;
  $('#digitizeName').value = feature.properties.nama || '';
  $('#digitizeDescription').value = feature.properties.keterangan || '';
  digitizeRender();
  if (zoom && map) {
    const geometryLayer = L.geoJSON(feature);
    const bounds = geometryLayer.getBounds();
    if (bounds.isValid()) {
      if (feature.geometry.type === 'Point') map.setView(bounds.getCenter(), Math.max(map.getZoom(),17));
      else map.fitBounds(bounds.pad(.35),{ maxZoom:19 });
    }
  }
}
function digitizeStart(mode) {
  if (!hasCapability('digitize')) return showToast('Akun ini tidak memiliki hak akses digitasi.',true);
  if (digitizeMode === mode) { stopDigitizeMode(); return; }
  if (digitizeDraft.length && !confirm('Batalkan gambar yang belum selesai?')) return;
  clearMeasure();
  digitizeDraft = [];
  digitizeCursor = null;
  digitizeMode = mode;
  if (mode !== 'edit') {
    digitizeSelectedId = null;
    $('#digitizeName').value = '';
    $('#digitizeDescription').value = '';
  }
  map.closePopup();
  map.doubleClickZoom.disable();
  map.getContainer().classList.add('digitize-map-active');
  // Saat layar kecil panel kiri harus tertutup agar kanvas dapat disentuh;
  // tombol Selesaikan/Urungkan/Batal tetap terlihat di toolbar mengambang.
  if (window.matchMedia('(max-width: 1120px)').matches) {
    $('.map-workspace').classList.add('panel-left-hidden','panel-right-hidden');
    $('.map-workspace').classList.remove('mobile-detail-open');
  }
  digitizeRender();
  setMapHint(digitizeModeMessage(),2400);
}
function stopDigitizeMode() {
  digitizeMode = null;
  digitizeDraft = [];
  digitizeCursor = null;
  if (map) {
    map.getContainer().classList.remove('digitize-map-active');
    if (activeTool !== 'distance') map.doubleClickZoom.enable();
  }
  digitizeRender();
}
function handleDigitizeMapClick(latlng) {
  if (!hasCapability('digitize') || !['point','line','polygon'].includes(digitizeMode)) return false;
  digitizeAddVertex(latlng);
  return true;
}
function digitizeAddVertex(latlng) {
  if (!latlng || !Number.isFinite(latlng.lat) || !Number.isFinite(latlng.lng)) return;
  if (digitizeFeatures.length >= DIGITIZE_MAX_FEATURES) {
    showToast(`Maksimal ${DIGITIZE_MAX_FEATURES} objek. Unduh atau hapus objek untuk melanjutkan.`,true);
    return;
  }
  if (digitizeMode === 'point') {
    digitizeCreateFeature({type:'Point',coordinates:[latlng.lng,latlng.lat]});
    // Satu titik per sesi supaya atribut objek yang baru disimpan langsung terlihat.
    return;
  }
  if (digitizeDraft.length >= DIGITIZE_MAX_VERTICES) {
    showToast(`Maksimal ${DIGITIZE_MAX_VERTICES} simpul untuk satu objek.`, true); return;
  }
  const prev = digitizeDraft[digitizeDraft.length - 1];
  if (prev && prev.distanceTo(latlng) < 0.025) return;
  digitizeDraft.push(latlng);
  digitizeCursor = null;
  digitizeRender();
}
function digitizeUndo() {
  if (!digitizeDraft.length) return;
  digitizeDraft.pop(); digitizeCursor = null; digitizeRender();
}
function digitizeLatLngsToGeometry(type, points) {
  const coordinates = points.map(point => [Number(point.lng.toFixed(8)),Number(point.lat.toFixed(8))]);
  if (type === 'line') return {type:'LineString',coordinates};
  if (type === 'polygon') return {type:'Polygon',coordinates:[[...coordinates,coordinates[0]]]};
  return null;
}
function digitizePolygonArea(ring) {
  const centerLatitude = ring.reduce((sum,item) => sum + item[1],0) / ring.length;
  const originLon = ring[0][0], originLat = ring[0][1];
  const scaleX = 111319.49079327357 * Math.cos(centerLatitude * Math.PI / 180);
  const scaleY = 111319.49079327357;
  let sum = 0;
  for (let i=0;i<ring.length-1;i++) {
    const a=ring[i],b=ring[i+1];
    const ax=(a[0]-originLon)*scaleX, ay=(a[1]-originLat)*scaleY;
    const bx=(b[0]-originLon)*scaleX, by=(b[1]-originLat)*scaleY;
    sum += ax*by - bx*ay;
  }
  return Math.abs(sum)/2;
}
function digitizeCross(a,b,c) {return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);}
function digitizeSegmentsIntersect(a,b,c,d) {
  const abC=digitizeCross(a,b,c), abD=digitizeCross(a,b,d), cdA=digitizeCross(c,d,a), cdB=digitizeCross(c,d,b);
  return (abC * abD < 0) && (cdA * cdB < 0);
}
function digitizeValidGeometry(geometry) {
  if (!digitizeSafeGeometry(geometry)) return 'Koordinat objek tidak valid.';
  if (geometry.type === 'LineString') {
    if (geometry.coordinates.length < 2) return 'Garis memerlukan minimal dua simpul.';
    const distance = geometry.coordinates.slice(1).reduce((acc,c,i) => acc +
      L.latLng(c[1],c[0]).distanceTo(L.latLng(geometry.coordinates[i][1],geometry.coordinates[i][0])),0);
    if (distance < 0.05) return 'Panjang garis terlalu kecil.';
  }
  if (geometry.type === 'Polygon') {
    const ring = geometry.coordinates[0];
    if (ring.length < 4) return 'Poligon memerlukan minimal tiga simpul.';
    if (ring[0][0] !== ring[ring.length-1][0] || ring[0][1] !== ring[ring.length-1][1]) return 'Poligon belum tertutup.';
    if (digitizePolygonArea(ring) < 0.25) return 'Luas poligon terlalu kecil atau titik segaris.';
    const edges = ring.length - 1;
    for (let i=0;i<edges;i++) for(let j=i+1;j<edges;j++) {
      if (j===i+1 || (i===0 && j===edges-1)) continue;
      if (digitizeSegmentsIntersect(ring[i],ring[i+1],ring[j],ring[j+1]))
        return 'Garis batas poligon saling berpotongan. Perbaiki simpul.';
    }
  }
  return null;
}
function digitizeCreateFeature(geometry) {
  const problem = digitizeValidGeometry(geometry);
  if (problem) { showToast(problem,true); return false; }
  const label = digitizeTypeLabel(geometry.type);
  const feature = {
    type:'Feature', id:digitizeGenerateId(), geometry,
    properties:{
      nama:$('#digitizeName').value.trim().slice(0,100) || `${label} ${digitizeFeatures.filter(item=>item.geometry.type===geometry.type).length+1}`,
      keterangan:$('#digitizeDescription').value.trim().slice(0,500),
      jenis:label,
      dibuat_pada:new Date().toISOString()
    }
  };
  digitizeFeatures.push(feature);
  digitizeSelectedId = feature.id;
  digitizePersist();
  stopDigitizeMode();
  showToast(`${label} berhasil didigitasi. Hasil dapat diunduh dari panel Digitasi.`);
  return true;
}
function digitizeFinish() {
  if (digitizeMode === 'edit') {
    stopDigitizeMode(); showToast('Perubahan geometri tersimpan pada draf digitasi.'); return;
  }
  if (!digitizeCanFinish()) return;
  const geometry = digitizeLatLngsToGeometry(digitizeMode,digitizeDraft);
  if (geometry) digitizeCreateFeature(geometry);
}
function digitizeMoveVertex(id,index,latlng) {
  const feature = digitizeFeatures.find(item => item.id === id);
  if (!feature || digitizeMode !== 'edit') return;
  const geometry = JSON.parse(JSON.stringify(feature.geometry));
  const newPosition = [Number(latlng.lng.toFixed(8)),Number(latlng.lat.toFixed(8))];
  if (geometry.type === 'Point') geometry.coordinates = newPosition;
  else if (geometry.type === 'LineString') geometry.coordinates[index] = newPosition;
  else if (geometry.type === 'Polygon') {
    geometry.coordinates[0][index] = newPosition;
    geometry.coordinates[0][geometry.coordinates[0].length-1] = [...geometry.coordinates[0][0]];
  }
  const problem = digitizeValidGeometry(geometry);
  if (problem) {showToast(`Perubahan dibatalkan: ${problem}`,true); digitizeRender(); return;}
  feature.geometry = geometry;
  digitizePersist(); digitizeRender();
}
function digitizeSaveAttributes() {
  const feature = digitizeFeatures.find(item => item.id === digitizeSelectedId);
  if (!feature) return;
  feature.properties.nama = $('#digitizeName').value.trim().slice(0,100) || digitizeTypeLabel(feature.geometry.type);
  feature.properties.keterangan = $('#digitizeDescription').value.trim().slice(0,500);
  digitizePersist(); digitizeRender(); showToast('Atribut objek berhasil diperbarui.');
}
function digitizeDeleteSelected() {
  const feature = digitizeFeatures.find(item => item.id === digitizeSelectedId);
  if (!feature || !confirm(`Hapus objek "${feature.properties.nama}" dari hasil digitasi?`)) return;
  digitizeFeatures = digitizeFeatures.filter(item => item.id !== digitizeSelectedId);
  digitizeSelectedId = null;
  $('#digitizeName').value = '';
  $('#digitizeDescription').value = '';
  digitizePersist(); digitizeRender(); showToast('Objek digitasi berhasil dihapus.');
}
function digitizeClearAll() {
  if (!digitizeFeatures.length) return;
  if (!confirm(`Hapus seluruh ${digitizeFeatures.length} objek digitasi untuk akun ini? Simpan salinan dengan mengunduh GeoJSON terlebih dahulu.`)) return;
  stopDigitizeMode();
  digitizeFeatures = []; digitizeSelectedId = null;
  $('#digitizeName').value = ''; $('#digitizeDescription').value = '';
  digitizePersist(); digitizeRender(); showToast('Hasil digitasi telah dikosongkan.');
}
function digitizeFeatureCollection() {
  return { type:'FeatureCollection', name:'Hasil Digitasi Terraloka',
    generated_at:new Date().toISOString(), features:digitizeFeatures.map(feature=>JSON.parse(JSON.stringify(feature))) };
}
function digitizeSaveFile(blob,name) {
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url; a.download=name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
}
function digitizeXmlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
}
function digitizeToKML() {
  const parts=digitizeFeatures.map(feature=>{
    const g=feature.geometry;
    const coords=p=>p.map(c=>`${c[0]},${c[1]},0`).join(' ');
    const geometry = g.type === 'Point' ? `<Point><coordinates>${g.coordinates[0]},${g.coordinates[1]},0</coordinates></Point>`
      : g.type === 'LineString' ? `<LineString><tessellate>1</tessellate><coordinates>${coords(g.coordinates)}</coordinates></LineString>`
      : `<Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>${coords(g.coordinates[0])}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
    return `<Placemark><name>${digitizeXmlEscape(feature.properties.nama)}</name><description>${digitizeXmlEscape(feature.properties.keterangan)}</description>${geometry}</Placemark>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Digitasi Terraloka</name>${parts.join('')}</Document></kml>`;
}
async function digitizeDownload(format) {
  if (!hasCapability('digitize')) return showToast('Akun ini tidak memiliki akses digitasi.',true);
  if (!digitizeFeatures.length) return showToast('Belum ada hasil digitasi yang dapat diunduh.',true);
  const desired=($('#digitizeExportName')?.value || '').trim().replace(/[^a-zA-Z0-9_-]+/g,'_').replace(/^_+|_+$/g,'').slice(0,90);
  const prefix=desired || `digitasi_terraloka_${new Date().toISOString().slice(0,10)}`;
  if (format === 'geojson') {
    digitizeSaveFile(new Blob([JSON.stringify(digitizeFeatureCollection(),null,2)], {type:'application/geo+json;charset=utf-8'}),`${prefix}.geojson`);
    showToast('Hasil digitasi GeoJSON berhasil diunduh.'); return;
  }
  if (format === 'kml') {
    digitizeSaveFile(new Blob([digitizeToKML()],{type:'application/vnd.google-earth.kml+xml;charset=utf-8'}),`${prefix}.kml`);
    showToast('Hasil digitasi KML berhasil diunduh.'); return;
  }
  if (format !== 'shp') return;
  const button=$('[data-digitize-export="shp"]');
  const before=button.textContent;
  button.disabled=true; button.textContent='Menyiapkan...';
  try {
    const response = await fetch(`${API}/digitasi/export?format=shp`,{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
      body:JSON.stringify(digitizeFeatureCollection())
    });
    if (!response.ok) {
      const body=await response.json().catch(()=>({detail:`HTTP ${response.status}`}));
      if (response.status === 401) logout(false);
      throw new Error(typeof body.detail === 'string' ? body.detail : 'Tidak dapat mengekspor Shapefile.');
    }
    const blob=await response.blob();
    digitizeSaveFile(blob,`${prefix}_shapefile.zip`);
    showToast('Shapefile ZIP berhasil diunduh (jenis geometri dipisahkan).');
  } catch (error) {showToast(`Ekspor SHP gagal: ${error.message}`,true);}
  finally {button.textContent=before; button.disabled=!digitizeFeatures.length;}
}
function digitizeBindEvents() {
  $$('.digitize-tool').forEach(button=>button.addEventListener('click',()=>digitizeStart(button.dataset.digitizeTool)));
  $('#digitizeUndo').addEventListener('click',digitizeUndo);
  $('#digitizeMapUndo').addEventListener('click',digitizeUndo);
  $('#digitizeFinish').addEventListener('click',digitizeFinish);
  $('#digitizeMapFinish').addEventListener('click',digitizeFinish);
  $('#digitizeCancel').addEventListener('click',stopDigitizeMode);
  $('#digitizeMapCancel').addEventListener('click',stopDigitizeMode);
  $('#digitizeSaveAttributes').addEventListener('click',digitizeSaveAttributes);
  $('#digitizeDeleteSelected').addEventListener('click',digitizeDeleteSelected);
  $('#digitizeClearAll').addEventListener('click',digitizeClearAll);
  $$('[data-digitize-export]').forEach(button=>button.addEventListener('click',()=>digitizeDownload(button.dataset.digitizeExport)));
  document.addEventListener('keydown',event=>{
    if (!digitizeMode || !$('#appView').classList.contains('is-visible') || event.target.matches('input,textarea,select')) return;
    if ((event.key==='Backspace' || (event.key.toLowerCase()==='z' && (event.ctrlKey || event.metaKey))) && digitizeDraft.length) {
      event.preventDefault(); digitizeUndo();
    }
  });
}
digitizeBindEvents();
