'use strict';
/* Terraloka Spatial: analisis persil, toponimi, rute jalan, dan edit nomor hak.
 * Data sumber dihitung dan diverifikasi oleh backend PostGIS; browser hanya merender.
 */
let spatialAnalysisLayer = null;
let spatialRouteGroup = null;
let spatialOriginMarker = null;
let spatialPickingStart = false;
let spatialOrigin = null;
let spatialPlaces = [];
let spatialSchools = [];
let spatialAnalysisResult = null;
let spatialAnalysisName = '';
let spatialInitialized = false;
const SPATIAL_CLASS_COLORS = {
  '0-60':'#48c9a5','60-120':'#ffbb75','120-250':'#7aa8fb','250plus':'#df90e7',
  '0-50':'#48c9a5','50-100':'#ffbb75','100-200':'#7aa8fb','200plus':'#df90e7'
};
const SPATIAL_BANDS = {
  '0-60':'<60 m²','60-120':'60–<120 m²','120-250':'120–<250 m²','250plus':'≥250 m²',
  '0-50':'0–50 m','50-100':'>50–100 m','100-200':'>100–200 m','200plus':'>200 m',
  '0-5pct':'0–5%','5-15pct':'>5–15%','15pluspct':'>15%','Tidak ada data luas':'Luas hak belum tersedia',
  'Tidak tercatat':'Status belum tercatat','Tidak terpetakan':'Tanpa kecocokan penggunaan lahan','Tidak tercakup zona':'Di luar zona terdata'
};
const SPATIAL_PALETTE = ['#55c9b2','#f0b77d','#7a9ce6','#d48ed5','#87c7e3','#c4a47d','#9bbd81','#d18f95','#a68ce0','#b4c6d8','#6cb6ab','#e0c97e'];
function spatialClassColor(classification) {
  if (SPATIAL_CLASS_COLORS[classification]) return SPATIAL_CLASS_COLORS[classification];
  let hash=0;
  for (const char of String(classification||'')) hash=((hash*31)+char.charCodeAt(0))>>>0;
  return SPATIAL_PALETTE[hash % SPATIAL_PALETTE.length];
}
function spatialClassLabel(name) {return SPATIAL_BANDS[name]||name;}
function spatialFillSelect(id, items, allText) {
  const el=$('#'+id); if(!el)return;
  const current=el.value;
  el.innerHTML='<option value="all">'+escapeHtml(allText)+'</option>'+items.map(v=>`<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
  if([...el.options].some(opt=>opt.value===current)) el.value=current;
}
function spatialInitAnalysisControls() {
  const ownership='<option value="all">Semua status hak</option><option value="milik">Hak Milik</option><option value="pakai">Hak Pakai</option><option value="unrecorded">Status belum tercatat</option>';
  $$('.analysis-owner-select').forEach(el=>el.innerHTML=ownership);
  const distances='<option value="within100">Maksimal 100 meter</option><option value="0-50">0–50 m</option><option value="50-100">Lebih dari 50–100 m</option><option value="100-200">Lebih dari 100–200 m</option><option value="200plus">Lebih dari 200 m</option><option value="all">Semua klasifikasi jarak</option>';
  $$('.analysis-distance-select').forEach(el=>el.innerHTML=distances);
  setSpatialType();
}
function spatialAnalysisParams(type, params) {
  const settings={
    area: ['areaBand','areaOwnership',null],
    rights:['rightsBand',null,null],
    area_check:['areaCheckBand','areaCheckOwnership',null],
    landuse:[null,'landuseOwnership',['landuse','landuseCategory']],
    facilities:['facilityBand','facilityOwnership',['facility_category','facilityCategory']],
    roads:['roadBand','roadOwnership',null],
    zones:[null,'zoneOwnership',['zone','zoneCategory']]
  }[type];
  if(!settings) throw new Error('Analisis tidak dikenali.');
  params.set('analysis',type);
  if(settings[0])params.set('band',$('#'+settings[0]).value);
  if(settings[1])params.set('ownership',$('#'+settings[1]).value);
  if(settings[2])params.set(settings[2][0],$('#'+settings[2][1]).value);
}
function spatialResultDetail(feature,type) {
  const p=feature.properties||{};
  const num=value=>Number(value).toLocaleString('id-ID',{maximumFractionDigits:2});
  if(type==='school')return `${num(p.jarak_sekolah_m)} m dari ${p.sekolah||'sekolah'}`;
  if(type==='facilities')return `${num(p.jarak_meter)} m dari ${p.toponimi_terdekat||'fasilitas'}`;
  if(type==='roads')return `${num(p.jarak_meter)} m dari ${p.nama_jalan_terdekat||'jalan'}`;
  if(type==='area_check')return p.selisih_luas_persen==null?'Data luas hak belum tersedia':`Selisih ${num(p.selisih_luas_persen)}%`;
  if(type==='zones')return `Zona ${p.zona_nilai_tanah||'tidak tercakup'}`;
  if(type==='landuse')return p.penggunaan_lahan||'Tidak terpetakan';
  if(type==='rights')return spatialClassLabel(p.klasifikasi);
  return `${num(p.luas_geometri_m2)} m²`;
}
function spatialText(id, value) {const el=$('#'+id); if (el) el.textContent=value;}
function spatialSafeFilename(value) {
  return (String(value||'').trim().replace(/[^a-z0-9_-]+/gi,'_').replace(/^_+|_+$/g,'').slice(0,90)) || 'hasil_analisis';
}
async function initSpatialTools() {
  if (!map) return;
  spatialInitAnalysisControls();
  if (!map.getPane('terralokaAnalysis')) {
    const pane=map.createPane('terralokaAnalysis');pane.style.zIndex='450';pane.style.pointerEvents='none';
  }
  if (spatialAnalysisLayer) map.removeLayer(spatialAnalysisLayer);
  spatialAnalysisLayer=L.geoJSON(null,{
    pane:'terralokaAnalysis',interactive:false,
    style:feature=>({color:spatialClassColor(feature.properties.klasifikasi),
      weight:3,opacity:.95,fillColor:spatialClassColor(feature.properties.klasifikasi),fillOpacity:.36})
  }).addTo(map);
  if (spatialRouteGroup) map.removeLayer(spatialRouteGroup);
  spatialRouteGroup=L.layerGroup().addTo(map);
  spatialOrigin=null;spatialOriginMarker=null;spatialPickingStart=false;spatialAnalysisResult=null;
  spatialText('analysisSummary','Pilih kategori dan jalankan analisis.');
  spatialText('analysisResults','');
  spatialText('navigationStartText','Titik berangkat belum dipilih.');
  spatialText('navigationResult','Peta rute ditampilkan setelah memilih tujuan dan titik awal.');
  $('#analysisDownload').disabled=true;$('#clearSpatialAnalysis').disabled=true;
  const promises=[api('/spatial/places'),
    hasCapability('search')?api('/spatial/schools'):Promise.resolve({schools:[]}),
    hasCapability('search')?api('/spatial/analysis-options'):Promise.resolve({landuse:[],facilities:[],zones:[]})];
  const results=await Promise.allSettled(promises);
  if (results[0].status==='fulfilled') {
    spatialPlaces=results[0].value.places||[];
    const options=spatialPlaces.map(p=>`<option value="${Number(p.id)}">${escapeHtml(p.name)} · ${escapeHtml(p.category)}</option>`);
    $('#navigationDestination').innerHTML='<option value="">Pilih tujuan...</option>'+options.join('');
  } else {
    $('#navigationDestination').innerHTML='<option value="">Data toponimi belum tersedia</option>';
    showToast('Toponimi: '+results[0].reason.message,true);
  }
  if (results[2].status==='fulfilled') {
    const opts=results[2].value;
    spatialFillSelect('landuseCategory',opts.landuse||[],'Semua penggunaan lahan');
    spatialFillSelect('facilityCategory',opts.facilities||[],'Semua jenis fasilitas');
    spatialFillSelect('zoneCategory',opts.zones||[],'Semua kelas zona');
  } else {showToast('Pilihan analisis: '+results[2].reason.message,true);}
  if (results[1].status==='fulfilled') {
    spatialSchools=results[1].value.schools||[];
    $('#schoolSelect').innerHTML='<option value="">Semua sekolah terdekat</option>'+spatialSchools.map(s=>`<option value="${Number(s.id)}">${escapeHtml(s.name)}</option>`).join('');
  } else {
    showToast('Daftar sekolah: '+results[1].reason.message,true);
  }
}
function clearSpatialSession() {
  spatialAnalysisLayer?.clearLayers();spatialRouteGroup?.clearLayers();
  spatialAnalysisResult=null;spatialPlaces=[];spatialSchools=[];
  spatialPickingStart=false;spatialOrigin=null;spatialOriginMarker=null;
}
function setSpatialType() {
  if (spatialAnalysisResult) clearSpatialAnalysis();
  const selected=$('#analysisType').value;
  $$('.analysis-mode-group').forEach(el=>{el.hidden=el.dataset.analyses!==selected;});
  spatialText('analysisSummary','Pilih klasifikasi yang sesuai, lalu jalankan analisis.');
}
function spatialClassCounts(counts) {
  return Object.entries(counts||{}).map(([name,n])=>`<span class="spatial-count"><i style="background:${spatialClassColor(name)}"></i>${escapeHtml(spatialClassLabel(name))}: <strong>${Number(n).toLocaleString('id-ID')}</strong></span>`).join('');
}
async function runSpatialAnalysis() {
  if (!hasCapability('search')) return showToast('Akses analisis memerlukan akun Pengguna atau lebih tinggi.',true);
  const button=$('#runSpatialAnalysis'), before=button.innerHTML;
  button.disabled=true;button.textContent='Menghitung di PostGIS...';
  spatialAnalysisResult=null;spatialAnalysisLayer?.clearLayers();
  $('#analysisDownload').disabled=true;$('#clearSpatialAnalysis').disabled=true;
  renderLayersLegend();
  spatialText('analysisSummary','Menghitung data spasial dan klasifikasi persil...');
  try {
    const type=$('#analysisType').value;
    const params=new URLSearchParams();
    let uri='/spatial/explore';
    if (type==='school') {
      uri='/spatial/school-proximity';
      params.set('band',$('#schoolBand').value);
      params.set('ownership',$('#schoolOwnership').value);
      if ($('#schoolSelect').value) params.set('school_id',$('#schoolSelect').value);
    } else if (type==='perjas') {
      uri='/spatial/landuse-rights';
      params.set('band',$('#perjasBand').value);
    } else {
      spatialAnalysisParams(type,params);
    }
    spatialAnalysisName='analisis_'+type+'_'+(params.get('band')||'semua');
    const result=await api(`${uri}?${params}`);
    spatialAnalysisResult=result;
    spatialAnalysisLayer.clearLayers();
    spatialAnalysisLayer.addData(result);
    renderLayersLegend();
    $('#analysisDownload').disabled=!result.features.length;
    $('#analysisExportName').value=spatialAnalysisName.replace(/_/g,' ');
    $('#clearSpatialAnalysis').disabled=false;
    $('#analysisSummary').innerHTML=`<strong>${Number(result.returned).toLocaleString('id-ID')} bidang ditampilkan</strong><span>Dari ${Number(result.total_matching).toLocaleString('id-ID')} bidang yang dianalisis</span><div class="spatial-count-grid">${spatialClassCounts(result.counts)}</div><small>${escapeHtml(result.method||'')}</small>`;
    const hits=result.features.slice(0,30);
    $('#analysisResults').innerHTML=hits.map(feature=>{
      const p=feature.properties||{};
      return `<button type="button" class="spatial-hit" data-analysis-feature="${Number(feature.id)}"><b>${escapeHtml(p.NO_NIB||`Persil ${feature.id}`)}</b><small>${escapeHtml(spatialResultDetail(feature,type))} · ${escapeHtml(p.TIPE_HAK||'Status belum tercatat')}</small></button>`;
    }).join('')+(result.features.length>30?`<small class="spatial-more">Menampilkan 30 dari ${result.features.length} hasil. Unduh berkas untuk seluruh hasil.</small>`:'');
    if (!result.features.length) spatialText('analysisResults','Tidak ada persil pada kriteria terpilih. Coba klasifikasi lain.');
    $$('.spatial-hit').forEach(btn=>btn.addEventListener('click',()=>spatialZoomFeature(Number(btn.dataset.analysisFeature))));
    if (spatialAnalysisLayer.getBounds().isValid()) map.fitBounds(spatialAnalysisLayer.getBounds().pad(.15),{maxZoom:17});
    showToast(`${result.returned} bidang ditemukan dalam analisis.`);
  } catch(err) {
    spatialText('analysisSummary',err.message);
    showToast('Analisis gagal: '+err.message,true);
  } finally {button.disabled=false;button.innerHTML=before;}
}
function spatialZoomFeature(id) {
  if (!spatialAnalysisResult) return;
  const f=spatialAnalysisResult.features.find(item=>Number(item.id)===id);
  if (!f) return;
  const bounds=L.geoJSON(f).getBounds();
  if (!bounds.isValid()) return;
  map.fitBounds(bounds.pad(.7),{maxZoom:19});
  const parcelLayer=layers.find(layer=>layerKind(layer)==='parcel' && String(layer.source_name||'').toLowerCase().includes('data persil hak milik'));
  const vec=parcelLayer && mapLayers[parcelLayer.id] ? findVectorLayer(mapLayers[parcelLayer.id].group,id):null;
  if (vec) selectFeature(vec.feature,parcelLayer,vec,bounds.getCenter());
  else L.popup({maxWidth:300}).setLatLng(bounds.getCenter()).setContent(
    `<div class="popup-heading">${escapeHtml(f.properties.NO_NIB||`Persil ${id}`)}</div><div class="popup-sub">Hasil analisis spasial</div><div class="popup-attrs"><div class="popup-row"><span>Klasifikasi</span><b>${escapeHtml(spatialClassLabel(f.properties.klasifikasi))}</b></div></div>`).openOn(map);
}
function clearSpatialAnalysis() {
  spatialAnalysisLayer?.clearLayers();
  spatialAnalysisResult=null;
  renderLayersLegend();
  spatialText('analysisSummary','Analisis dibersihkan.');spatialText('analysisResults','');
  $('#analysisDownload').disabled=true;$('#clearSpatialAnalysis').disabled=true;
}
async function spatialDownloadAnalysis() {
  if(!spatialAnalysisResult?.features?.length)return;
  const button=$('#analysisDownload');
  const format=$('#analysisFormat').value;
  const typedName=$('#analysisExportName').value.trim();
  const filename=spatialSafeFilename(typedName||spatialAnalysisName);
  button.disabled=true;button.textContent='Menyiapkan unduhan...';
  try{
    const response=await fetch(`${API}/spatial/export?${new URLSearchParams({format,download_name:filename})}`,{
      method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify({type:'FeatureCollection',features:spatialAnalysisResult.features})
    });
    if(!response.ok){const error=await response.json().catch(()=>({}));throw new Error(error.detail||'Ekspor gagal.');}
    const blob=await response.blob();
    const disposition=response.headers.get('content-disposition')||'';
    const match=disposition.match(/filename="?([^";]+)"?/i);
    const name=match?.[1]||`${filename}.${format==='shp'?'zip':format}`;
    digitizeSaveFile(blob,name);
    showToast(`Hasil analisis ${format.toUpperCase()} berhasil diunduh.`);
  }catch(err){showToast(err.message,true);}
  finally{button.disabled=!spatialAnalysisResult?.features?.length;button.textContent='Unduh hasil analisis';}
}
function spatialSetOrigin(latlng) {
  spatialOrigin=L.latLng(latlng.lat,latlng.lng);spatialPickingStart=false;
  if (spatialOriginMarker) spatialRouteGroup.removeLayer(spatialOriginMarker);
  spatialOriginMarker=L.circleMarker(spatialOrigin,{radius:7,color:'#fff',weight:2,fillColor:'#328cf4',fillOpacity:1})
    .bindTooltip('Titik berangkat',{permanent:false}).addTo(spatialRouteGroup);
  spatialText('navigationStartText',`Titik awal: ${spatialOrigin.lat.toFixed(6)}, ${spatialOrigin.lng.toFixed(6)}`);
  $('#navigationPickStart').classList.remove('active');
}
function handleSpatialMapClick(latlng) {
  if (!spatialPickingStart) return false;
  spatialSetOrigin(latlng);
  showToast('Titik berangkat dipilih. Pilih tujuan dan cari rute.');
  return true;
}
function spatialPickOrigin() {
  if (!map)return;
  if (typeof stopDigitizeMode === 'function' && digitizeMode)stopDigitizeMode();
  if (activeTool)stopMeasureMode();
  spatialPickingStart=!spatialPickingStart;
  $('#navigationPickStart').classList.toggle('active',spatialPickingStart);
  if (spatialPickingStart) {
    $('#navigationDetails').open=true;
    showToast('Klik lokasi awal pada peta.');
    spatialText('navigationStartText','Mode pilih titik aktif: klik peta untuk menentukan lokasi awal.');
  }
}
function spatialUseDeviceLocation() {
  if (!navigator.geolocation) return showToast('Browser tidak mendukung GPS.',true);
  navigator.geolocation.getCurrentPosition(pos=>{
    spatialSetOrigin(L.latLng(pos.coords.latitude,pos.coords.longitude));
    map.setView(spatialOrigin,16);showToast('Lokasi perangkat dijadikan titik awal.');
  },()=>showToast('Izin lokasi ditolak atau lokasi tidak dapat dideteksi.',true),{enableHighAccuracy:true,timeout:12000});
}
function spatialGoogleMaps() {
  const id=Number($('#navigationDestination').value||0);
  const target=spatialPlaces.find(p=>p.id===id);
  if (!target) return showToast('Pilih tujuan toponimi dahulu.',true);
  const query=new URLSearchParams({api:'1',destination:`${target.latitude},${target.longitude}`,travelmode:'walking'});
  if (spatialOrigin) query.set('origin',`${spatialOrigin.lat},${spatialOrigin.lng}`);
  window.open('https://www.google.com/maps/dir/?'+query.toString(),'_blank','noopener,noreferrer');
}
async function spatialFindRoute() {
  const id=Number($('#navigationDestination').value||0), target=spatialPlaces.find(p=>p.id===id);
  if (!target) return showToast('Pilih tujuan dari daftar toponimi.',true);
  if (!spatialOrigin) return showToast('Tentukan titik awal dengan klik peta atau lokasi saya.',true);
  const button=$('#navigationRoute'),text=button.innerHTML;
  button.disabled=true;button.textContent='Menghitung jalur...';
  spatialRouteGroup.clearLayers();spatialOriginMarker=null;spatialSetOrigin(spatialOrigin);
  try {
    const query=new URLSearchParams({start_lat:spatialOrigin.lat,start_lon:spatialOrigin.lng,destination_id:id});
    const result=await api(`/spatial/route?${query}`);
    const road=L.geoJSON(result.route,{style:{color:'#40bdf5',weight:6,opacity:.95}}).addTo(spatialRouteGroup);
    const accessStyle={color:'#ffb26d',weight:3,opacity:.95,dashArray:'6 7'};
    L.geoJSON(result.start_access,{style:accessStyle,interactive:false}).addTo(spatialRouteGroup);
    L.geoJSON(result.end_access,{style:accessStyle,interactive:false}).addTo(spatialRouteGroup);
    L.circleMarker([target.latitude,target.longitude],{radius:7,color:'#fff',weight:2,fillColor:'#fa8548',fillOpacity:1})
      .bindTooltip(escapeHtml(target.name),{permanent:false}).addTo(spatialRouteGroup);
    const bounds=spatialRouteGroup.getBounds?.() || road.getBounds();
    if(bounds.isValid())map.fitBounds(bounds.pad(.24),{maxZoom:18});
    const d=Number(result.distance_m);
    const walkMinutes=Math.max(1,Math.round(d/75));
    $('#navigationResult').innerHTML=`<strong>${escapeHtml(target.name)}</strong><span>${d.toLocaleString('id-ID',{maximumFractionDigits:0})} m · ±${walkMinutes} menit berjalan (asumsi 4,5 km/jam)</span><small>Jalur jalan: ${Number(result.network_distance_m).toFixed(0)} m. Akses garis lurus ke/dari jalan: ${Number(result.start_access_m+result.end_access_m).toFixed(0)} m.</small>`;
    showToast('Rute jalan lokal ditampilkan.');
  } catch(err) {
    spatialText('navigationResult',err.message+' Coba Google Maps untuk pilihan rute di luar data jalan.');
    showToast('Rute lokal: '+err.message,true);
  } finally {button.disabled=false;button.innerHTML=text;}
}
function spatialClearRoute() {
  spatialRouteGroup?.clearLayers();
  spatialOriginMarker=null;spatialOrigin=null;spatialPickingStart=false;
  spatialText('navigationStartText','Titik berangkat belum dipilih.');
  spatialText('navigationResult','Rute dibersihkan.');
  $('#navigationPickStart').classList.remove('active');
}
function spatialEditPopup() {
  if(!selectedFeature || !selectedLeafletLayer || !roleCanEdit())return;
  const p=selectedFeature.properties||{};
  const html=`<form id="parcelQuickEdit" class="parcel-quick-edit" autocomplete="off">
    <h3>Ubah nomor persil</h3>
    <label for="editNoHm">Nomor hak</label><input id="editNoHm" required maxlength="40" value="${escapeHtml(p.NO_HM==='Belum Tercatat'?'':(p.NO_HM||''))}" placeholder="Isi nomor hak" />
    <label for="editNoNib">Nomor bidang</label><input id="editNoNib" required maxlength="40" value="${escapeHtml(p.NO_NIB==='Tidak Tercatat'?'':(p.NO_NIB||''))}" placeholder="Isi nomor bidang" />
    <p>Hanya kedua nomor ini yang diperbarui. Luas dan bentuk bidang tidak berubah.</p>
    <div class="popup-edit-actions"><button type="button" id="cancelQuickEdit">Batal</button><button type="submit">Simpan</button></div>
    <small id="parcelEditError" role="alert"></small>
  </form>`;
  selectedLeafletLayer.setPopupContent(html);
}
async function spatialSubmitEdit(e) {
  if(e.target.id!=='parcelQuickEdit')return;
  e.preventDefault();
  if(!selectedFeature || !roleCanEdit())return;
  const button=e.target.querySelector('[type=submit]');button.disabled=true;
  try{
    const result=await api(`/spatial/parcels/${Number(selectedFeature.id)}`,{method:'PATCH',body:JSON.stringify({no_hm:$('#editNoHm').value.trim(),no_nib:$('#editNoNib').value.trim()})});
    selectedFeature.properties={...selectedFeature.properties,...result.properties};
    const layer=layers.find(l=>l.id===selectedLeafletLayer._terralokaLayerId);
    if (layer)selectedLeafletLayer.setPopupContent(popupHtml(selectedFeature,layer));
    showToast('Nomor hak dan NIB berhasil diperbarui.');
  }catch(err){spatialText('parcelEditError',err.message);button.disabled=false;}
}
function handleSpatialAction(e) {
  const targetEdit=e.target.closest('[data-edit-parcel]');
  if(targetEdit){e.preventDefault();spatialEditPopup();return;}
  if(e.target.closest('#cancelQuickEdit')) {
    const layer=layers.find(l=>l.id===selectedLeafletLayer?._terralokaLayerId);
    if(layer)selectedLeafletLayer.setPopupContent(popupHtml(selectedFeature,layer));return;
  }
  const destination=e.target.closest('[data-route-destination]');
  if(destination){
    e.preventDefault();
    $('#navigationDestination').value=destination.dataset.routeDestination;
    $('#navigationDetails').open=true;
    showToast('Tujuan dipilih dari toponimi. Tentukan titik berangkat untuk mencari rute.');
  }
}
// Handler submit khusus popup dinamis.
document.addEventListener('submit',spatialSubmitEdit);
$('#analysisType').addEventListener('change',setSpatialType);
$('#runSpatialAnalysis').addEventListener('click',runSpatialAnalysis);
$('#clearSpatialAnalysis').addEventListener('click',clearSpatialAnalysis);
$('#analysisDownload').addEventListener('click',spatialDownloadAnalysis);
$('#navigationPickStart').addEventListener('click',spatialPickOrigin);
$('#navigationMyLocation').addEventListener('click',spatialUseDeviceLocation);
$('#navigationGoogle').addEventListener('click',spatialGoogleMaps);
$('#navigationRoute').addEventListener('click',spatialFindRoute);
$('#navigationClear').addEventListener('click',spatialClearRoute);
