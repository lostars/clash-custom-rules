// ==UserScript==
// @name         FlacDownloader → aria2
// @namespace    flacdownloader.aria2
// @version      0.6.14
// @author       lostars
// @description  flacdownloader aria2下载支持。不支持Deezer。
// @match        https://flacdownloader.com/*
// @match        https://www.flacdownloader.com/*
// @homepageURL  https://github.com/lostars/clash-custom-rules
// @supportURL   https://github.com/lostars/clash-custom-rules/issues
// @updateURL    https://raw.githubusercontent.com/lostars/clash-custom-rules/main/flacdownloader-aria2.user.js
// @downloadURL  https://raw.githubusercontent.com/lostars/clash-custom-rules/main/flacdownloader-aria2.user.js
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      *
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  const KEY = 'flacdownloader-aria2';
  const DEFAULTS = {endpoint:'http://127.0.0.1:6800/jsonrpc',secret:'',dir:''};
  function loadConfig() {
    let saved = GM_getValue(KEY, {}) || {};
    if (typeof saved === 'string') {
      try { saved = JSON.parse(saved); } catch { saved = {}; }
    }
    return Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, typeof saved?.[k] === 'string' ? saved[k] : DEFAULTS[k]]));
  }
  let cfg = loadConfig();
  function saveConfig(next) {
    GM_setValue(KEY, next);
    const stored = loadConfig();
    if (Object.keys(DEFAULTS).some(k => stored[k] !== next[k])) throw Error('配置保存失败：油猴存储回读不一致');
    cfg = stored;
    return stored;
  }
  const sleep = ms => new Promise(r => setTimeout(r,ms));
  const pathType = () => location.pathname.replace(/\/$/,'').split('/').pop();
  // The native download page removes dl_track after loading it. Snapshot it early.
  function readTrack() { try { const d=JSON.parse(localStorage.getItem('dl_track')||'null'); return ['qobuz','tidal'].includes(d?.source) && d.track?.url ? {...d.track,fdSource:d.source} : null; } catch {return null;} }
  let single = pathType()==='download' ? readTrack() : null;
  let lastPath=location.href, panel=null, job=null, rpcSeq=0;
  let albumCache=null, formatCache=null, scanTimer=0;
  const inserted = new Map();
  const submitted = new Map();
  const escErr = e => String(e?.message || e).replace(/https?:\/\/\S+/gi,'[URL]');

  function endpoint(value) {
    const u=new URL(value.trim());
    if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash) throw Error('请输入有效的 HTTP(S) RPC 地址');
    if(u.pathname==='/')u.pathname='/jsonrpc';
    return u.href;
  }
  function rpc(method, args=[], settings=cfg) {
    const id=`fd-${Date.now()}-${++rpcSeq}`;
    return new Promise((resolve,reject)=>{
      GM_xmlhttpRequest({method:'POST',url:endpoint(settings.endpoint),anonymous:true,timeout:15000,
        headers:{'Content-Type':'application/json'},data:JSON.stringify({jsonrpc:'2.0',id,method:`aria2.${method}`,params:settings.secret?[`token:${settings.secret}`,...args]:args}),
        onload(r){try{if(r.status<200||r.status>=300)throw Error(`RPC HTTP ${r.status}`);const d=JSON.parse(r.responseText);if(d.error)throw Error(escErr(d.error.message||'RPC error'));if(d.id!==id||!('result'in d))throw Error('无效 RPC 响应');resolve(d.result);}catch(e){reject(e);}},
        onerror:()=>reject(Error('RPC 网络连接失败')),ontimeout:()=>reject(Error('RPC 超时，请先检查 aria2 是否已收到任务')),onabort:()=>reject(Error('RPC 请求取消'))});
    });
  }
  async function api(path, body, headers={}) {
    const u=new URL(path,location.origin);
    if(u.origin!==location.origin)throw Error('拒绝跨站 API 请求');
    const r=await fetch(u.href,{credentials:'same-origin',cache:'no-store',...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)})});
    if(!r.ok){const e=Error(r.status===429?'网站下载配额已达上限 (429)':r.status===403?'网站拒绝授权 (403)，请在原生页面完成验证后再试':r.status===404?'资源不存在或地区不可用 (404)':`网站 API HTTP ${r.status}`);e.status=r.status;throw e;}
    const d=await r.json();if(d.error)throw Error('网站 API 返回错误');return d;
  }
  async function authorize() {
    // Use only the current same-origin session pass, issued by the site's own verification.
    // Do not forge tokens, retry a denial, or attempt a challenge bypass.
    const sp=localStorage.getItem('fd_sp');
    if(!sp){const e=Error('尚无网站授权会话。请刷新页面，完成网站原生安全验证后再试。');e.status=403;throw e;}
    const d=await api('/prepare',{sp});
    if(!d.t)throw Error('网站没有签发下载授权');
    if(typeof d.quedan==='number')localStorage.setItem('fd_sp_quedan',String(d.quedan));
    return d.t;
  }
  const clean=s=>String(s??'').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g,'_').replace(/\s+/g,' ').trim().slice(0,150).replace(/[. ]+$/g,'').replace(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?=\.|$)/i,'_$1');
  function albumName(a){return clean(`${a.artist||a.albumArtist||''} - ${a.title||''}`)||'Album';}
  function filename(t, a, n, format) {
    const ext=t.fdSource==='tidal'?tidalExtension(n):Number(format)===5?'.mp3':'.flac';
    if(a){const num=String(t.trackNumber||0).padStart(2,'0');const prefix=Number(t.discTotal)>1?`${t.discNumber||1}-${num}`:num;
      const title=t.version?`${t.title} (${t.version})`:t.title;const artist=t.artist||t.albumArtist||'';
      return `${prefix}. ${clean(artist?`${artist} - ${title}`:title)||'Track'}${ext}`;}
    // Single tracks use structured song fields, not the server's numbered filename.
    const title=t.version?`${t.title||''} (${t.version})`:t.title||'';
    const artist=t.artist||t.albumArtist||'';
    return (clean(artist&&title?`${artist} - ${title}`:title||artist)||'Track')+ext;
  }
  function joinDir(base,name){const sep=/^[A-Za-z]:\\|^\\\\/.test(base)?'\\':'/';return base.replace(/[\\/]+$/,'')+sep+name;}
  function audioURL(s){try{const u=new URL(s);if(u.protocol==='https:'&&/^streaming-qobuz-[a-z0-9-]+\.akamaized\.net$/i.test(u.hostname)&&u.pathname==='/file'&&!u.username&&!u.password)return u.href;}catch{}throw Error('网站未返回已支持的 Qobuz CDN 直链');}
  function tidalExtension(name){const ext=String(name||'').match(/\.(flac|m4a|mp4|aac|mp3)$/i)?.[0];if(!ext)throw Error('Tidal 未返回可识别的音频文件格式');return ext.toLowerCase();}
  function tidalURL(value){try{const u=new URL(String(value||'').trim());return u.protocol==='https:'&&!u.username&&!u.password&&(u.hostname==='tidal.com'||u.hostname==='www.tidal.com'||u.hostname==='listen.tidal.com')&&/^\/(?:browse\/)?track\/\d+\/?$/.test(u.pathname)?u.href:null;}catch{return null;}}
  function tidalAudioURL(value){try{const u=new URL(value);if(u.protocol==='https:'&&!u.username&&!u.password&&(u.hostname==='audio.tidal.com'||u.hostname.endsWith('.audio.tidal.com'))&&u.pathname.startsWith('/mediatracks/'))return 'https://dl.flacdownloader.com/cdn?url='+encodeURIComponent(u.href);}catch{}throw Error('网站未返回已支持的 Tidal 音频资源');}
  async function getAlbum(id){if(!/^[a-z0-9]+$/i.test(id))throw Error('无效专辑 ID');if(albumCache?.id===id)return albumCache.promise;const promise=api(`/api/qobuz/album/${encodeURIComponent(id)}`).then(d=>{if(!d.album||!Array.isArray(d.tracks))throw Error('无效专辑响应');return d;}).catch(e=>{if(albumCache?.promise===promise)albumCache=null;throw e;});albumCache={id,promise};return promise;}
  function qualityNumber(value){const n=Number(value);return Number.isFinite(n)&&n>0?n:null;}
  function qualityRate(value){const n=qualityNumber(value);return n===null?null:n>=1000?n/1000:n;}
  function albumFormats(a){
    const sr=qualityRate(a.samplingRate);
    const list=[{id:6,label:'FLAC CD',bitDepth:16,samplingRate:44.1,desc:'无损，CD 音质'},{id:5,label:'MP3',bitrate:320,desc:'兼容所有设备，体积小'}];
    if(a.hires)list.unshift({id:7,label:'FLAC Hi-Res',bitDepth:24,samplingRate:sr===null?null:Math.min(sr,96),desc:'高解析度'});
    if(a.hires&&sr>96)list.unshift({id:27,label:'FLAC Hi-Res Max',bitDepth:24,samplingRate:sr,desc:'专辑最高解析度'});
    return list;
  }
  // Presentation only: keep API ids, API availability and native button matching unchanged.
  function qualityDisplay(f,source='qobuz'){
    const id=String(f.id), rawLabel=String(f.label||id).trim(), desc=typeof f.desc==='string'?f.desc.trim():'';
    const nativeText=[rawLabel,desc].join(' ');
    const textDepth=nativeText.match(/(\d+)\s*[-–]?\s*bit\b/i)?.[1];
    const textRate=nativeText.match(/(\d+(?:\.\d+)?)\s*kHz\b/i)?.[1];
    const textBitrate=nativeText.match(/(\d+(?:\.\d+)?)\s*(?:kbps|kb\/s|kbit\/s)\b/i)?.[1];
    let depth=qualityNumber(f.bitDepth)??qualityNumber(textDepth), rate=qualityRate(f.samplingRate)??qualityRate(textRate);
    let bitrate=qualityNumber(f.bitrate??f.bitRate)??qualityNumber(textBitrate);
    if(bitrate!==null&&bitrate>=10000)bitrate/=1000;
    let maxRate=null,maxDepth=null, fallback='';
    if(source==='qobuz'){
      if(id==='5'){bitrate??=320;fallback='有损压缩，兼容性好';}
      if(id==='6'){depth??=16;rate??=44.1;fallback='无损，CD 音质';}
      if(id==='7'||id==='27'){depth??=24;if(rate===null)maxRate=id==='7'?96:192;fallback=id==='7'?'高解析度无损':'最高解析度无损';}
    }else if(source==='tidal'){
      // Tidal formats can describe a quality tier rather than an individual master.
      if(id==='LOSSLESS'){if(depth===null)maxDepth=16;if(rate===null)maxRate=44.1;fallback='无损，CD 音质';}
      else if(/HI.?RES|MAX/i.test(id)){if(depth===null)maxDepth=24;if(rate===null)maxRate=192;fallback='高解析度无损，实际规格取决于曲目';}
    }
    // Avoid repeating values already included in the native label.
    let label=rawLabel;
    if(bitrate!==null&&/\b(?:MP3|AAC)\s+\d+(?:\.\d+)?$/i.test(label)&&Number(label.match(/\d+(?:\.\d+)?$/)[0])===bitrate)label+=' kbps';
    const parts=[];
    if(depth!==null&&!/\d+\s*[-–]?\s*bit\b/i.test(label))parts.push(`${depth}-bit`);
    if(rate!==null&&!/\d+(?:\.\d+)?\s*kHz\b/i.test(label))parts.push(`${rate} kHz`);
    if(bitrate!==null&&!/\d+(?:\.\d+)?\s*(?:kbps|kb\/s|kbit\/s)\b/i.test(label))parts.push(`${bitrate} kbps`);
    if(maxDepth!==null||maxRate!==null)parts.push('最高 '+[maxDepth!==null?`${maxDepth}-bit`:null,maxRate!==null?`${maxRate} kHz`:null].filter(Boolean).join(' / '));
    if(parts.length)label+=' · '+parts.join(' / ');
    const recommended=source==='qobuz'?id==='6':id==='LOSSLESS';
    if(recommended)label+='（推荐）';
    return {label,detail:desc||fallback||(maxRate!==null?'实际音质以下载文件为准':'')};
  }
  function qualityField(card,choices,source='qobuz'){
    const label=el('label','音质','fd-field'),select=el('select'),detail=el('small','','fd-quality-detail');
    const displays=choices.map(f=>qualityDisplay(f,source));
    choices.forEach((f,i)=>{const o=el('option',displays[i].label);o.value=String(f.id);select.append(o);});
    const update=()=>{const d=displays[select.selectedIndex];detail.textContent=d?.detail||'';detail.hidden=!d?.detail;};
    select.addEventListener('change',update);label.append(select,detail);card.append(label);update();return select;
  }
  async function formats(t){
    const source=t.fdSource==='tidal'?'tidal':'qobuz';
    const key=source+':'+t.url+':'+String(t.lossless);
    if(formatCache?.url===key)return formatCache.promise;
    const q=new URLSearchParams({url:t.url});if(t.bitDepth)q.set('bd',t.bitDepth);if(t.samplingRate)q.set('sr',t.samplingRate);
    const path=source==='tidal'?'/api/tidal/formats'+(t.lossless===false?'?lossless=0':''):`/api/qobuz/formats?${q}`;
    const promise=api(path).then(d=>{const f=(d.formats||[]).filter(x=>source==='tidal'?typeof x.id==='string'&&x.id.trim()&&typeof x.label==='string':[5,6,7,27].includes(Number(x.id)));if(!f.length)throw Error('没有可用音质');return f;}).catch(e=>{if(formatCache?.promise===promise)formatCache=null;throw e;});formatCache={url:key,promise};return promise;
  }
  // Export only normalized music tags and artwork, never signed audio URLs or credentials.
  function metadataRecord(t,a,d,body,out,gid,source){
    const m=d.m&&typeof d.m==='object'?d.m:{};
    const values=v=>[...new Set((Array.isArray(v)?v:[v]).filter(x=>typeof x==='string'||typeof x==='number').map(x=>String(x).trim()).filter(Boolean))];
    const pick=(...v)=>v.find(x=>values(x).length)||'';
    const num=v=>{const n=parseInt(v,10);return Number.isFinite(n)&&n>0?n:0;};
    const pair=(v,total)=>num(v)?`${num(v)}${num(total)?'/'+num(total):''}`:'';
    const tags={};const add=(k,v)=>{const x=values(v);if(x.length)tags[k]=x;};
    const track=pick(m.track,t.trackNumber,body.trackNumber), trackTotal=pick(m.track_total,t.trackTotal,body.trackTotal,a?.tracksCount);
    const disc=pick(m.disk,t.discNumber,body.discNumber), discTotal=pick(m.disk_total,t.discTotal,body.discTotal,a?.discCount);
    add('TITLE',pick(m.title,t.title));add('ARTIST',pick(m.artists,m.artist,t.artists,t.artist));
    add('ALBUM',pick(m.album,t.album,a?.title));add('ALBUMARTIST',pick(m.album_artist,t.albumArtist,a?.artist,m.artist,t.artist));
    add('TRACKNUMBER',pair(track,trackTotal));add('TRACKTOTAL',num(trackTotal)||'');
    add('DISCNUMBER',pair(disc,discTotal));add('DISCTOTAL',num(discTotal)||'');
    add('DATE',pick(m.date,m.year,t.date,a?.date));add('LENGTH',num(pick(m.duration,body.duration))*1000||'');
    add('BPM',num(pick(m.bpm,t.bpm))||'');
    for(const [tag,k] of Object.entries({GENRE:'genre',PUBLISHER:'label',ISRC:'isrc',BARCODE:'barcode',COPYRIGHT:'copyright',COMPOSER:'composer',PRODUCER:'producer',WORK:'work'}))add(tag,pick(m[k],t[k],a?.[k]));
    add('ITUNESADVISORY',(typeof m.explicit==='boolean'?m.explicit:!!t.explicit)?'1':'0');
    add('SOURCE',pick(m.source,source));add('SOURCEID',pick(m.source_id,t.id));
    return {file:out,gid,tags,coverUrl:pick(m.cover,body.cover,t.cover,a?.cover)};
  }
  async function metadataCover(value){
    let url;try{url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||!['static.qobuz.com','resources.tidal.com'].includes(url.hostname))return null;}catch{return null;}
    const candidates=[url.href];if(/_(?:\d+|max|org)\.jpg$/i.test(url.pathname))for(const size of [600,300])candidates.push(url.href.replace(/_(?:\d+|max|org)\.jpg$/i,`_${size}.jpg`));
    for(const candidate of [...new Set(candidates)]){
      const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),10000);
      try{const r=await fetch('/cover?url='+encodeURIComponent(candidate),{credentials:'same-origin',signal:controller.signal});if(!r.ok||Number(r.headers.get('Content-Length'))>12*1024*1024)continue;
        const blob=await r.blob();if(blob.size<128||blob.size>12*1024*1024)continue;
        const b=new Uint8Array(await blob.slice(0,8).arrayBuffer());const mime=b[0]===255&&b[1]===216&&b[2]===255?'image/jpeg':b[0]===137&&b[1]===80&&b[2]===78&&b[3]===71?'image/png':null;if(!mime)continue;
        const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=reject;reader.readAsDataURL(blob);});return {mime,data};
      }catch{}finally{clearTimeout(timer);}
    }return null;
  }
  async function exportMetadata(records,album){
    if(!records.length)return null;
    const covers={},coverKeys=new Map(),tracks=[];let missing=0;
    for(const r of records){let cover=null;if(r.coverUrl){if(!coverKeys.has(r.coverUrl)){const pic=await metadataCover(r.coverUrl);const key=pic?'cover'+(Object.keys(covers).length+1):null;if(key)covers[key]=pic;coverKeys.set(r.coverUrl,key);}cover=coverKeys.get(r.coverUrl);}
      if(!cover)missing++;tracks.push({file:r.file,gid:r.gid,tags:r.tags,...(cover?{cover}:{})});}
    const name=(album?albumName(album):records[0].file.replace(/\.[^.]+$/,''))+'.json';
    const data={schema:'flacdownloader-metadata/v1',kind:album?'album':'single',name:name.slice(0,-5),tracks,covers};
    const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'}));
    const link=el('a');link.href=url;link.download=name;link.style.display='none';document.body.append(link);try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
    return {name,missing};
  }
  async function pushTrack(t,a,format,settings,base){
    if(!t.url||t.streamable===false)throw Error('曲目不可用');
    const source=t.fdSource==='tidal'?'tidal':'qobuz';
    if(source==='tidal'&&(a||!tidalURL(t.url)))throw Error('无效 Tidal 单曲');
    const key=JSON.stringify([source,settings.endpoint,base,a?.id||'',t.id||t.url,format]);
    if(submitted.has(key))return {already:true,record:submitted.get(key)};
    const token=await authorize();
    if(source==='tidal'){
      const body={url:t.url,id:t.id||'',title:t.title||'',artist:t.artist||'',album:t.album||'',cover:(t.cover||'').replace('/250x250-','/1000x1000-'),version:t.version||'',date:t.date||'',trackNumber:t.trackNumber||'',discNumber:t.discNumber||'',isrc:t.isrc||'',barcode:t.barcode||'',copyright:t.copyright||'',duration:Math.round((t.durationMs||0)/1000),explicit:!!t.explicit,formatId:String(format)};
      const d=await api('/tidal-asset',body,{'X-DL-Token':token});
      if(d.k||d.encrypted===true)throw Error('该音频需要额外处理，无法直接推送 aria2');
      const url=tidalAudioURL(d.u);
      const ext=tidalExtension(d.n);
      if(/LOSSLESS|FLAC/i.test(format)&&ext!=='.flac')throw Error('Tidal 返回的文件格式与无损音质不一致');
      const opts={out:filename(t,null,d.n,format),'allow-overwrite':'false','auto-file-renaming':'false',split:'1','max-connection-per-server':'1',continue:'false',referer:location.origin+'/','header':['Origin: '+location.origin]};
      if(base)opts.dir=base;
      const gid=await rpc('addUri',[[url],opts],settings);if(typeof gid!=='string'||!gid)throw Error('aria2 未返回任务 GID');const record=metadataRecord(t,a,d,body,opts.out,gid,source);submitted.set(key,record);return {already:false,record};
    }
    const body={};for(const k of ['url','title','artist','album','cover','albumArtist','date','trackNumber','trackTotal','discNumber','discTotal','genre','label','isrc','copyright','composer','barcode','version','work'])body[k]=t[k]||'';
    if(a){body.album=body.album||a.title||'';body.albumArtist=body.albumArtist||a.artist||'';body.cover=body.cover||a.cover||'';body.date=body.date||a.date||'';body.fuente='album';}
    body.duration=Math.round((t.durationMs||0)/1000);body.explicit=!!t.explicit;body.formatId=Number(format);
    const d=await api('/qobuz-asset',body,{'X-DL-Token':token});
    const url=audioURL(d.u);
    if(d.n&&/\.(flac|mp3)$/i.test(d.n)&&!d.n.toLowerCase().endsWith(Number(format)===5?'.mp3':'.flac'))throw Error('返回的音频格式与所选音质不一致');
    const opts={out:filename(t,a,d.n,format),'allow-overwrite':'false','auto-file-renaming':'false'};
    if(base)opts.dir=a?joinDir(base,albumName(a)):base;
    const gid=await rpc('addUri',[[url],opts],settings);if(typeof gid!=='string'||!gid)throw Error('aria2 未返回任务 GID');const record=metadataRecord(t,a,d,body,opts.out,gid,source);submitted.set(key,record);return {already:false,record};
  }
  function el(tag,text,cls){const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;}
  function btn(text,action,cls='fd-btn'){const b=el('button',text,cls);b.type='button';b.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();Promise.resolve().then(action).catch(err=>notice(escErr(err),true));});return b;}
  function notice(message,error=false){const e=el('div',message,'fd-toast');if(error)e.style.borderColor='#f87171';document.body.append(e);setTimeout(()=>e.remove(),6500);}
  function modal(title,isolated=false){if(panel)panel.remove();const overlay=el('div',null,'fd-overlay');const card=el('section',null,'fd-panel');card.setAttribute('role','dialog');card.setAttribute('aria-label',title);const head=el('header',null,'fd-head');head.append(el('strong',title),btn('×',()=>{panel?.remove();panel=null;}));card.append(head);overlay.append(card);if(isolated){panel=el('div');const shadow=panel.attachShadow({mode:'closed'});const style=el('style');style.textContent=document.getElementById('fd-aria2-css')?.textContent||'';shadow.append(style,overlay);}else panel=overlay;document.body.append(panel);return card;}
  function status(card){const p=el('pre','','fd-status');card.append(p);return (s,err=false)=>{p.textContent=s;p.style.color=err?'#fca5a5':'#cbd5e1';};}
  function settings(){
    cfg = loadConfig();
    const card=modal('aria2 设置',true);
    const form=el('div',null,'fd-form');
    const inputs={};
    let secretHint;
    for(const [k,label] of [['endpoint','RPC 地址'],['secret','RPC Secret'],['dir','下载根目录（aria2 所在机器）']]){
      const field=el('div',null,'fd-field');
      const l=el('label',label);l.htmlFor=`fd-config-${k}`;
      const i=el('input');i.id=l.htmlFor;i.type=k==='secret'?'password':'text';
      i.value=cfg[k];i.autocomplete='off';i.spellcheck=false;
      i.placeholder=k==='dir'?'留空使用 aria2 默认目录':k==='secret'?'未设置可留空':'';
      field.append(l);
      if(k==='secret'){
        i.classList.add('fd-secret');i.autocomplete='off';i.autocapitalize='off';
        const wrap=el('div',null,'fd-secret-wrap');
        const toggle=btn('显示',()=>{const show=i.type==='password';const value=i.value;i.type=show?'text':'password';i.value=value;toggle.textContent=show?'隐藏':'显示';toggle.setAttribute('aria-pressed',String(show));},'fd-btn fd-secret-toggle');
        toggle.setAttribute('aria-pressed','false');toggle.setAttribute('aria-label','显示或隐藏 RPC Secret');
        wrap.append(i,toggle);field.append(wrap);
        secretHint=el('small',cfg.secret?'已保存 Secret':'未设置 Secret','fd-secret-hint');
        field.append(secretHint);
        const updateHint=()=>{secretHint.textContent=i.value===cfg.secret?(cfg.secret?'已保存 Secret':'未设置 Secret'):'Secret 已修改，尚未保存';};
        i.addEventListener('input',updateHint);i.addEventListener('change',updateHint);
      }else field.append(i);
      form.append(field);inputs[k]=i;
    }
    card.append(form);
    const values=()=>({endpoint:endpoint(inputs.endpoint.value),secret:inputs.secret.value,dir:inputs.dir.value.trim()});
    const row=el('div',null,'fd-actions');card.append(row);const log=status(card);
    const persist=v=>{const stored=saveConfig(v);for(const k of Object.keys(DEFAULTS))inputs[k].value=stored[k];secretHint.textContent=stored.secret?'已保存 Secret':'未设置 Secret';};
    const test=btn('测试并保存',async()=>{const v=values();test.disabled=save.disabled=true;try{log('正在连接…');const [ver,opt]=await Promise.all([rpc('getVersion',[],v),rpc('getGlobalOption',[],v)]);persist(v);log(`连接成功 · aria2 ${ver.version}\n默认目录：${opt.dir||'(未知)'}\n配置已保存并验证回读`);}catch(e){log(escErr(e),true);}finally{test.disabled=save.disabled=false;}});
    const save=btn('保存',()=>{try{persist(values());log('配置已保存并验证回读');}catch(e){log(escErr(e),true);}},'fd-btn fd-primary');
    row.append(test,save);
  }
  async function chooseAlbum({album,tracks,choices}){
    if(job)throw Error('已有任务正在提交，请先结束当前队列');
    const card=modal('aria2 · 专辑下载');card.append(el('p',albumName(album)));const root=loadConfig().dir;card.append(el('small',`保存目录：${root?joinDir(root,albumName(album)):'(aria2 默认目录) / '+albumName(album)}`));const select=qualityField(card,choices);
    const checks=[];if(album&&tracks.length>1){const row=el('div',null,'fd-actions');row.append(btn('全选',()=>checks.forEach(c=>{if(!c.disabled)c.checked=true;})),btn('全不选',()=>checks.forEach(c=>{c.checked=false;})));card.append(row);}
    const list=el('div',null,'fd-list');tracks.forEach(t=>{const l=el('label',null,'fd-track');const c=el('input');c.type='checkbox';c.disabled=t.streamable===false||!t.url;c.checked=!c.disabled;checks.push(c);l.append(c,el('span',`${album?`${t.trackNumber||''}. `:''}${t.title||'Untitled'}${c.disabled?'（不可用）':''}`));list.append(l);});card.append(list);
    card.append(el('small','下载的源文件不包含元数据，提交后自动导出 JSON，请与专辑目录平级存放。'));
    const actions=el('div',null,'fd-actions');card.append(actions);const log=status(card);const start=btn('推送到 aria2',async()=>{if(job)return;const picked=tracks.filter((_,i)=>checks[i].checked&&!checks[i].disabled);if(!picked.length){log('请至少选择一首歌',true);return;}const format=Number(select.value);if(!choices.some(f=>Number(f.id)===format))return;const settingsSnapshot=loadConfig();job={stop:false};const state=job;start.disabled=true;select.disabled=true;checks.forEach(c=>c.disabled=true);let ok=0,failed=0,skipped=0;const lines=[],records=[];const report=s=>log(`${s}\n${lines.slice(-12).join('\n')}`);try{
      report('检查 aria2 连接…');const opt=await rpc('getGlobalOption',[],settingsSnapshot);const base=settingsSnapshot.dir||opt.dir;if(album&&!base)throw Error('无法获取 aria2 默认目录，请在设置里填写');
      for(let i=0;i<picked.length&&!state.stop;i++){const t=picked[i];report(`${i+1}/${picked.length} · ${t.title}`);try{const r=await pushTrack(t,album,format,settingsSnapshot,base);if(r.record)records.push(r.record);if(r.already){skipped++;lines.push(`跳过：${t.title}（本页已提交）`);}else{ok++;lines.push(`已提交：${t.title}`);}}catch(e){failed++;lines.push(`失败：${t.title} · ${escErr(e)}`);if(e.status===403||e.status===429||!e.status){state.stop=true;break;}}if(i+1<picked.length&&!state.stop)await sleep(1200);}
      if(records.length){report('正在导出元数据…');try{const meta=await exportMetadata(records,album);lines.push(`已请求保存：${meta.name}${meta.missing?'（'+meta.missing+' 首未取得封面）':''}`);}catch(e){lines.push(`元数据导出失败：${escErr(e)}（可重新点击提交导出）`);}}
      report(`${state.stop?'已停止':'提交结束'} · 成功 ${ok} / 失败 ${failed} / 跳过 ${skipped}`);
    }catch(e){log(escErr(e),true);}finally{job=null;start.disabled=false;select.disabled=false;checks.forEach((c,i)=>c.disabled=tracks[i].streamable===false||!tracks[i].url);}} ,'fd-btn fd-primary');actions.append(start,btn('停止后续提交',()=>{if(job)job.stop=true;}),btn('设置',settings));
  }
  async function openAlbum(id){const d=await getAlbum(id);await chooseAlbum({album:d.album,tracks:d.tracks,choices:albumFormats(d.album)});}
  // Single-track downloads never pass an album to the destination/name builder.
  async function submitSingle(t,format){
    if(job)throw Error('已有任务正在提交，请先结束当前任务');
    const settingsSnapshot=loadConfig();job={stop:false};
    try{
      const opt=await rpc('getGlobalOption',[],settingsSnapshot);
      return await pushTrack(t,null,format,settingsSnapshot,settingsSnapshot.dir||opt.dir);
    }finally{job=null;}
  }
  async function openSingle(t,choices=null,autoSubmit=false){
    if(!t?.url)throw Error('未取得当前歌曲信息，请返回搜索页重新进入下载页面');
    if(job)throw Error('已有任务正在提交，请先结束当前任务');
    choices=choices||await formats(t);
    const card=modal('aria2 · 单曲下载');
    card.append(el('p',`${t.artist?t.artist+' - ':''}${t.title||'单曲'}`));
    const select=qualityField(card,choices,t.fdSource==='tidal'?'tidal':'qobuz');
    card.append(el('small','下载的源文件不包含元数据，提交后自动导出 JSON。'));
    const actions=el('div',null,'fd-actions');card.append(actions);const log=status(card);
    const run=async()=>{
      if(job)return;
      const format=t.fdSource==='tidal'?select.value:Number(select.value);if(!choices.some(f=>String(f.id)===String(format)))return;
      start.disabled=select.disabled=true;log(`正在提交… · ${t.title||'单曲'}`);
      let ok=0,failed=0,skipped=0,line='';
      try{const result=await submitSingle(t,format);if(result.already){skipped++;line=`跳过：${t.title||'单曲'}（本页已提交）`;}else{ok++;line=`已提交：${t.title||'单曲'}`;}if(result.record){log('正在导出元数据…');try{const meta=await exportMetadata([result.record],null);line+=`\n已请求保存：${meta.name}${meta.missing?'（未取得封面）':''}`;}catch(e){line+=`\n元数据导出失败：${escErr(e)}（可重新点击提交导出）`;}}}
      catch(e){failed++;line=`失败：${t.title||'单曲'} · ${escErr(e)}`;}
      finally{log(`提交结束 · 成功 ${ok} / 失败 ${failed} / 跳过 ${skipped}\n${line}`,failed>0);start.disabled=select.disabled=false;}
    };
    const start=btn('推送到 aria2',run,'fd-btn fd-primary');actions.append(start,btn('设置',settings));
    if(autoSubmit)await run();
  }
  // Keep the site's visual language for each entry point, without copying handlers or links.
  function nativeDownloadButton(native,key,action,text){
    const card=key==='album-result',quality=key.startsWith('single:'),track=key.startsWith('album:')&&native.tagName==='A';
    const kind=card?'card':quality?'quality':track?'track':key.startsWith('album:')?'album':key.startsWith('resolve:')?'resolve':'search';
    const b=btn(null,action,'fd-inline');b.dataset.fdAria2='1';b.dataset.fdKind=kind;b.title=text;b.setAttribute('aria-label',text);
    if(card){
      b.classList.add('flex','items-center','gap-1.5','px-3','py-2','rounded-xl','text-sm','font-semibold','text-white','transition-all','active:scale-95');
      b.style.background='var(--primary, var(--qobuz, #3F78D1))';
    }else{
      // Native classes are already present in the site's stylesheet (including theme and hover rules).
      for(const name of native.classList)b.classList.add(name);
      if(native.style.background)b.style.background=native.style.background;
      if(native.style.color)b.style.color=native.style.color;
    }
    const label=el('span',text,'fd-inline-label');
    if(quality){
      const info=el('div',null,'text-left min-w-0 flex-1');
      label.classList.add('text-white','text-sm','font-semibold');info.append(label);b.append(info);
      const icon=native.querySelector(':scope > span');
      if(icon?.querySelector('svg')){const copy=icon.cloneNode(true);copy.setAttribute('aria-hidden','true');b.append(copy);}
    }else{
      const icon=(kind==='album'||kind==='track')?native.querySelector('svg'):null;
      if(icon){const copy=icon.cloneNode(true);copy.setAttribute('aria-hidden','true');copy.setAttribute('focusable','false');b.append(copy);}
      b.append(label);
    }
    return b;
  }
  function addBeside(native,key,action,text='aria2下载'){const prior=inserted.get(native);if(prior?.key===key&&prior.button.isConnected)return;if(prior)prior.button.remove();const b=nativeDownloadButton(native,key,action,text);native.insertAdjacentElement('afterend',b);inserted.set(native,{key,button:b});}
  function clearButtons(){for(const {button} of inserted.values())button.remove();inserted.clear();}
  function albumButton(){return [...document.querySelectorAll('button:not([data-fd-aria2])')].find(b=>b.classList.contains('px-5')&&b.classList.contains('py-2.5')&&b.classList.contains('rounded-xl')&&b.style.background.includes('--primary')&&b.closest('.theme-qobuz'));}
  async function scanAlbum(id){const native=albumButton();if(native)addBeside(native,`album:${id}`,()=>openAlbum(id),'aria2下载');
    const links=[...document.querySelectorAll('a[title][href$="/download"]')].filter(a=>a.closest('.theme-qobuz')&&a.parentElement?.classList.contains('min-w-[5rem]'));
    if(!links.length)return;let d;try{d=await getAlbum(id);}catch{return;}if(pathType()!=='album'||new URLSearchParams(location.search).get('id')!==id)return;
    for(const a of links){if(!a.isConnected)continue;const row=a.parentElement.parentElement;const num=row.querySelector('span.w-6')?.textContent.trim();const title=row.querySelector('p.text-sm.truncate')?.textContent.trim();if(!num||!title)continue;const matches=d.tracks.filter(t=>String(t.trackNumber)===num&&`${t.title}${t.version?` (${t.version})`:''}`===title);if(matches.length===1&&matches[0].streamable!==false)addBeside(a,`album:${id}:${matches[0].id}`,()=>openSingle(matches[0]));}
  }
  function scanSingle(){single=single||readTrack();if(!single)return;const native=[...document.querySelectorAll('button.group.w-full:not([data-fd-aria2])')].filter(b=>b.classList.contains('justify-between')&&b.classList.contains('py-3.5'));if(!native.length)return;const t=single;for(const b of native){const label=b.querySelector('p.font-semibold')?.textContent.trim();if(!label)continue;addBeside(b,`single:${t.url}:${label}`,async()=>{const f=await formats(t);const matches=f.filter(x=>String(x.label||'').trim()===label);if(matches.length===1)await openSingle(t,matches,true);else await openSingle(t,f);},'aria2下载');}}
  const lang=()=>{const first=location.pathname.split('/').filter(Boolean)[0];return ['en','pt','fr','de','zh','ja','ru','ar','ko','it'].includes(first)?first:'es';};
  const normalized=value=>String(value??'').normalize('NFC').replace(/\s+/g,' ').trim();
  function qobuzURL(value,kind){
    try{const u=new URL(String(value||'').trim());return ['https:','http:'].includes(u.protocol)&&!u.username&&!u.password&&(u.hostname==='qobuz.com'||u.hostname.endsWith('.qobuz.com'))&&new RegExp(`(?:^|/)${kind}/(?:[^/]+/)?[a-z0-9]+/?$`,'i').test(u.pathname)?u.href:null;}catch{return null;}
  }
  function searchTracks(source='qobuz'){
    // Reuse the site's rendered Qobuz search results. No React hooks or second search.
    try{const d=JSON.parse(sessionStorage.getItem(`fd_search_${source}_${lang()}`)||'null');const q=new URLSearchParams(location.search).get('q');if(!Array.isArray(d?.tracks)||(q&&!d.artista&&normalized(d.currentQuery)!==normalized(q)))return [];return d.tracks.filter(t=>source==='tidal'?tidalURL(t.url):qobuzURL(t.url,'track')).map(t=>({...t,fdSource:source}));}catch{return [];}
  }
  function removeButton(native){const v=inserted.get(native);if(v){v.button.remove();inserted.delete(native);}}
  function matchingTrack(native,tracks){
    const row=native.parentElement;
    const info=[...row.children].find(x=>x.matches('div[title].min-w-0'));
    const title=normalized(info?.querySelector('p .truncate')?.textContent);
    const description=normalized(info?.querySelector('p.text-xs')?.textContent);
    const tidalDescription=normalized(info?.querySelector('p.text-xs > span.truncate')?.textContent);
    const tooltip=normalized(info?.title);
    if(!title||!tooltip||!description)return null;
    let matches=tracks.filter(t=>{
      const tidal=t.fdSource==='tidal';const full=t.title+(tidal&&t.version?` (${t.version})`:'');
      const artistNames=tidal&&Array.isArray(t.artists)?t.artists.map(a=>a.name).filter(Boolean).join(', '):'';
      const desc=[t.artist||'',artistNames].filter(Boolean).map(a=>normalized(a+(t.album?' · '+t.album:'')));
      return normalized(full)===title&&normalized(`${t.artist} – ${full}`)===tooltip&&desc.includes(tidal?tidalDescription:description);
    });
    if(matches.length>1){const cover=row.querySelector('img')?.getAttribute('src');if(cover){const exact=matches.filter(t=>t.cover===cover);if(exact.length)matches=exact;}}
    // If identical display metadata refers to different IDs, do not guess.
    const unique=[...new Map(matches.map(t=>[t.url,t])).values()];
    return unique.length===1&&unique[0].streamable!==false?unique[0]:null;
  }
  function scanQobuz(){
    const tracks=searchTracks();
    for(const a of document.querySelectorAll('.theme-qobuz a.btn-download.no-underline')){
      if(!a.classList.contains('px-3')||!a.classList.contains('py-2'))continue;
      const t=matchingTrack(a,tracks);
      if(!t){removeButton(a);continue;}
      addBeside(a,`qobuz:${t.url}`,()=>{const current=matchingTrack(a,searchTracks());if(!a.isConnected||current?.url!==t.url)throw Error('搜索结果已变化，请重新选择');return openSingle(current);});
    }
    scanLink('track');
  }
  function scanTidal(){
    const tracks=searchTracks('tidal');
    for(const a of document.querySelectorAll('.theme-tidal a.btn-download.no-underline')){
      if(!a.classList.contains('px-3')||!a.classList.contains('py-2'))continue;
      const t=matchingTrack(a,tracks);
      if(!t){removeButton(a);continue;}
      addBeside(a,`tidal:${t.url}`,()=>{const current=matchingTrack(a,searchTracks('tidal'));if(!a.isConnected||current?.url!==t.url)throw Error('搜索结果已变化，请重新选择');return openSingle(current);});
    }
    scanLink('track','tidal');
  }
  function scanLink(kind,source='qobuz'){
    // Native link resolver has an input in a flex row with a sibling submit/search button.
    for(const input of document.querySelectorAll(`.theme-${source} input[placeholder*="${source}.com/${kind}/"]`)){
      const row=input.parentElement?.parentElement;
      const native=[...(row?.children||[])].find(e=>e.tagName==='BUTTON'&&!e.dataset.fdAria2);
      if(!native)continue;
      addBeside(native,`resolve:${source}:${kind}`,async()=>{
        const url=source==='tidal'?tidalURL(input.value):qobuzURL(input.value,kind);if(!url)throw Error('请输入有效的 '+source+' '+(kind==='album'?'专辑':'歌曲')+'链接');
        if(kind==='album'){
          const id=new URL(url).pathname.split('/').filter(Boolean).at(-1);
          await openAlbum(id);
        }else{
          const t=await api(`/api/${source}/track?${new URLSearchParams({url})}`);
          if(!(source==='tidal'?tidalURL(t.url):qobuzURL(t.url,'track'))||!t.title)throw Error('网站未返回有效的歌曲');
          await openSingle({...t,fdSource:source});
        }
      });
    }
  }
  const albumCardSelector='.theme-qobuz button.text-left.rounded-xl.p-2';
  function nativeAlbumTitle(card){
    const title=card.querySelector('p.text-sm.font-medium.truncate');
    return normalized([...(title?.childNodes||[])].filter(n=>!(n.nodeType===1&&n.classList.contains('fd-album-version'))).map(n=>n.textContent).join(''));
  }
  function albumCardInfo(card){
    const info=card.querySelector('p.mt-1.flex');
    const spans=[...(info?.querySelectorAll('span')||[])];
    const year=spans.map(x=>normalized(x.textContent)).find(x=>/^\d{4}$/.test(x))||'';
    const count=spans.map(x=>normalized(x.textContent)).find(x=>/^\d+\s+/.test(x))||'';
    const cover=card.querySelector('img')?.getAttribute('src')||'';
    return {title:nativeAlbumTitle(card),artist:normalized(card.querySelector('p.text-xs.truncate')?.textContent),year,count:parseInt(count,10)||0,cover};
  }
  // The native card is keyed by album ID, but its public DOM contains no ID.
  // Use the site's read-only album search to resolve the rendered metadata; never click the card.
  function coverIdentity(value){try{const u=new URL(value,location.origin);return u.hostname+u.pathname.replace(/_(?:\d+|max|org)\.jpg$/i,'.jpg');}catch{return '';}}
  function matchesAlbumCard(a,info){
    return /^[a-z0-9]+$/i.test(String(a.id||''))&&normalized(a.title)===info.title&&normalized(a.artist)===info.artist&&
        (!info.year||String(a.year||'')===info.year)&&(!info.count||Number(a.tracksCount)===info.count)&&
        (!info.cover||!a.cover||coverIdentity(info.cover)===coverIdentity(a.cover));
  }
  // Cache only the visible search pages, for version and audio specification display.
  let albumVersionSearch=null;
  function displayAlbumQuality(card,album){
    const row=card.querySelector('p.mt-1.flex');if(!row)return;
    const depth=qualityNumber(album?.bitDepth),rate=qualityRate(album?.samplingRate);
    const label=depth!==null&&rate!==null?`${depth}/${rate}kHz`:'';
    // Reuse the native Hi-Res span; create the exact same native style for CD albums.
    const badges=[...row.children].filter(n=>n.tagName==='SPAN');
    const native=badges.find(n=>n.dataset.fdQuality==='native'||normalized(n.textContent)==='Hi-Res');
    const added=badges.filter(n=>n.dataset.fdQuality==='added');
    if(!label){
      for(const n of added)n.remove();
      if(native?.dataset.fdQuality==='native'){
        if(native.textContent!=='Hi-Res')native.textContent='Hi-Res';
        delete native.dataset.fdQuality;native.classList.remove('fd-album-quality');native.removeAttribute('title');
      }
      row.classList.remove('fd-album-specs');return;
    }
    let badge=native||added[0];
    if(native){for(const n of added)n.remove();}
    else{for(const n of added.slice(1))n.remove();}
    if(!badge){
      badge=el('span',label,'px-1 rounded text-[10px] font-semibold');
      badge.style.color='var(--primary)';badge.style.border='1px solid var(--primary)';
      badge.dataset.fdQuality='added';row.append(badge);
    }else if(native){badge.dataset.fdQuality='native';}
    if(badge.textContent!==label)badge.textContent=label;
    badge.classList.add('fd-album-quality');row.classList.add('fd-album-specs');
    const tip=`专辑最高音质：${depth}-bit / ${rate} kHz`;if(badge.title!==tip)badge.title=tip;
  }
  function displayAlbumVersion(card,albums){
    const title=card.querySelector('p.text-sm.font-medium.truncate');if(!title)return;
    const info=albumCardInfo(card);
    const matches=[...new Map(albums.filter(a=>matchesAlbumCard(a,info)).map(a=>[String(a.id),a])).values()];
    const album=matches.length===1?matches[0]:null;
    displayAlbumQuality(card,album);
    let version=normalized(album?.version);
    if(version&&(info.title.toLowerCase().endsWith(`(${version.toLowerCase()})`)||info.title.toLowerCase().endsWith(`[${version.toLowerCase()}]`)||info.title.toLowerCase().endsWith(version.toLowerCase())))version='';
    const existing=title.querySelector('.fd-album-version');
    if(!version){existing?.remove();title.classList.remove('fd-album-title-with-version');return;}
    const label=` (${version})`;
    if(!existing){const span=el('span',label,'fd-album-version');title.append(span);}
    else if(existing.textContent!==label)existing.textContent=label;
    title.classList.add('fd-album-title-with-version');
  }
  function scanAlbumVersions(cards){
    const q=new URLSearchParams(location.search).get('q')?.trim();
    if(!q||!cards.length)return;
    const page=location.href;
    if(albumVersionSearch?.page!==page)albumVersionSearch={page,albums:[],done:false,pending:false,retryAt:0};
    const state=albumVersionSearch;
    if(state.done||state.albums.length>=cards.length){for(const card of cards)displayAlbumVersion(card,state.albums);return;}
    if(state.pending||Date.now()<state.retryAt)return;
    state.pending=true;
    const count=cards.length;
    void (async()=>{
      try{
        while(state.albums.length<count&&!state.done){
          const d=await api(`/api/qobuz/albums/search?${new URLSearchParams({q,offset:String(state.albums.length)})}`);
          if(albumVersionSearch!==state||location.href!==page)return;
          if(!Array.isArray(d.albums))throw Error('无效专辑搜索响应');
          state.albums.push(...d.albums);state.done=!d.has_more||!d.albums.length;
        }
        if(location.href===page&&albumVersionSearch===state){for(const card of document.querySelectorAll(albumCardSelector))displayAlbumVersion(card,state.albums);}
      }catch{state.retryAt=Date.now()+30000;}finally{state.pending=false;}
    })();
  }
  async function resolveAlbumCard(card){
    const page=location.href;
    const q=new URLSearchParams(location.search).get('q')?.trim();
    const info=albumCardInfo(card);
    if(!q||!info.title||!info.artist)throw Error('无法识别当前专辑，请进入详情页下载');
    const displayed=card.parentElement.querySelectorAll('button.text-left.rounded-xl.p-2').length;
    let offset=0;const matches=new Map();
    // Re-read only the pages already displayed. Never guess an ambiguous album ID.
    do {
      const d=await api(`/api/qobuz/albums/search?${new URLSearchParams({q,offset:String(offset)})}`);
      if(!Array.isArray(d.albums))throw Error('无效专辑搜索响应');
      for(const a of d.albums){
        if(!matchesAlbumCard(a,info))continue;
        matches.set(String(a.id),a);
      }
      offset+=d.albums.length;
      if(!d.has_more||!d.albums.length)break;
    }while(offset<displayed);
    if(page!==location.href||!card.isConnected||JSON.stringify(albumCardInfo(card))!==JSON.stringify(info))throw Error('搜索结果已变化，请重新选择');
    if(matches.size!==1)throw Error(matches.size?'存在多个匹配的专辑版本，请进入详情页下载':'未找到对应专辑，请刷新搜索结果或进入详情页下载');
    return matches.keys().next().value;
  }
  let resolvingAlbumCard=false;
  function scanAlbumResults(){
    scanLink('album');
    // The added button is a sibling; ordinary native card navigation is unchanged.
    const cards=[...document.querySelectorAll(albumCardSelector)].filter(card=>card.parentElement?.classList.contains('grid-cols-2'));
    scanAlbumVersions(cards);
    for(const native of cards){
      const grid=native.parentElement;
      if(!grid?.classList.contains('grid-cols-2')||!native.querySelector('p.text-sm.font-medium.truncate')||!native.querySelector('p.text-xs.truncate'))continue;
      addBeside(native,'album-result',async()=>{
        if(job)throw Error('已有任务正在提交，请先结束当前任务');
        if(resolvingAlbumCard)return;
        const b=inserted.get(native)?.button;
        resolvingAlbumCard=true;
        if(b){b.disabled=true;b.querySelector('.fd-inline-label').textContent='读取中…';}
        const page=location.href;
        try{
          const id=await resolveAlbumCard(native);
          const d=await getAlbum(id);
          if(page!==location.href||!native.isConnected)throw Error('搜索结果已变化，请重新选择');
          await chooseAlbum({album:d.album,tracks:d.tracks,choices:albumFormats(d.album)});
        }finally{resolvingAlbumCard=false;if(b){b.disabled=false;b.querySelector('.fd-inline-label').textContent='aria2下载';}}
      });
      const b=inserted.get(native)?.button;if(!b)continue;
      grid.classList.add('fd-album-grid');b.classList.add('fd-card-download');
      const left=native.offsetLeft+native.offsetWidth-6,top=native.offsetTop+6;
      if(b.style.left!==`${left}px`)b.style.left=`${left}px`;
      if(b.style.top!==`${top}px`)b.style.top=`${top}px`;
    }
  }
  function scan(){if(!document.body)return;if(lastPath!==location.href){clearButtons();albumVersionSearch=null;lastPath=location.href;albumCache=null;formatCache=null;single=pathType()==='download'?readTrack():null;}for(const [n,v] of inserted)if(!n.isConnected){v.button.remove();inserted.delete(n);}if(pathType()==='album'){const id=new URLSearchParams(location.search).get('id');if(id)void scanAlbum(id);else scanAlbumResults();}else if(pathType()==='qobuz')scanQobuz();else if(pathType()==='tidal')scanTidal();else if(pathType()==='download')scanSingle();}
  function init(){const css=el('style');css.id='fd-aria2-css';css.textContent=`.fd-btn{font:inherit;font-size:13px;color:#dbeafe;background:#17263b;border:1px solid #456386;border-radius:8px;padding:7px 11px;cursor:pointer;white-space:nowrap}.fd-btn:hover{background:#25456b}.fd-btn:disabled{opacity:.5;cursor:default}.fd-inline[data-fd-aria2]{box-sizing:border-box;flex-shrink:0;cursor:pointer;white-space:nowrap;align-items:center}.fd-inline[data-fd-aria2]:disabled{opacity:.5;cursor:default}.fd-inline[data-fd-kind="album"],.fd-inline[data-fd-kind="resolve"]{justify-content:center}.fd-inline[data-fd-kind="track"]{gap:4px;font-size:inherit;margin-inline-start:4px}.fd-inline[data-fd-kind="track"] svg{flex-shrink:0}.fd-inline[data-fd-kind="quality"]{margin:0}.fd-inline[data-fd-kind="search"]{margin-inline-start:0}.fd-inline[data-fd-kind="album"]:hover,.fd-inline[data-fd-kind="card"]:hover{filter:brightness(1.1)}.fd-album-grid{position:relative}.fd-album-title-with-version{white-space:normal!important;overflow-wrap:anywhere}.fd-album-version{font-weight:inherit}.fd-album-specs.flex{display:flex;flex-wrap:wrap;align-items:center;column-gap:3px;row-gap:3px;container-type:inline-size}.fd-album-specs>span{white-space:nowrap;flex-shrink:0}.fd-album-quality{display:inline-block;max-width:100%;white-space:nowrap;line-height:1.4;font-size:10px;padding-inline:3px}@container (max-width:145px){.fd-album-specs>span{font-size:10px}.fd-album-specs>span:nth-child(n):not(.fd-album-quality){padding-inline:2px}.fd-album-specs>span:first-child:not(.fd-album-quality){padding-inline:0}.fd-album-specs>.fd-album-quality{font-size:9px;padding-inline:2px}}.fd-card-download{position:absolute;z-index:2;transform:translateX(-100%);margin:0;box-shadow:0 2px 8px #0006}.fd-primary{background:#2563eb;border-color:#2563eb;color:white}.fd-overlay{position:fixed;inset:0;z-index:2147483647;background:#0008;display:flex;align-items:center;justify-content:center;padding:16px}.fd-panel{box-sizing:border-box;width:min(520px,100%);max-height:85vh;overflow:auto;padding:18px;background:#10151d;color:#e2e8f0;border:1px solid #364153;border-radius:12px;font:14px/1.5 system-ui;box-shadow:0 12px 48px #0009}.fd-panel *{box-sizing:border-box}.fd-head,.fd-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}.fd-head strong{flex:1;font-size:17px}.fd-form label,.fd-field{display:block;margin:10px 0}.fd-panel input:not([type=checkbox]),.fd-panel select{width:100%;display:block;background:#0a101a;color:#e2e8f0;border:1px solid #425169;border-radius:6px;padding:8px;margin-top:4px;font:inherit} .fd-panel select{appearance:none!important;-webkit-appearance:none!important;padding:8px 36px 8px 12px!important;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'%3E%3Cpath d='m4 6 4 4 4-4' fill='none' stroke='%23cbd5e1' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")!important;background-repeat:no-repeat!important;background-position:right 12px center!important;background-size:16px 16px!important}.fd-secret-wrap{display:flex;align-items:stretch;gap:8px;margin-top:4px}.fd-panel input.fd-secret{flex:1;min-width:0;width:auto;margin:0;color:#e2e8f0!important;-webkit-text-fill-color:#e2e8f0!important;opacity:1!important;font:14px/1.5 system-ui,sans-serif!important;letter-spacing:normal!important;text-indent:0!important;caret-color:#e2e8f0!important}.fd-panel input.fd-secret[type=password]{-webkit-text-security:disc!important}.fd-panel input.fd-secret[type=text]{-webkit-text-security:none!important}.fd-panel input.fd-secret::placeholder{-webkit-text-fill-color:#94a3b8;color:#94a3b8}.fd-panel input.fd-secret:-webkit-autofill{-webkit-text-fill-color:#e2e8f0!important;box-shadow:0 0 0 1000px #0a101a inset!important}.fd-secret-toggle{flex-shrink:0;min-width:52px;display:inline-flex;align-items:center;justify-content:center;margin:0;line-height:1}.fd-form .fd-field>label{margin:0}.fd-panel .fd-secret-hint{margin:4px 0 0;font-size:12px}.fd-list{max-height:40vh;overflow:auto;margin:8px 0 12px}.fd-track{display:flex;gap:8px;align-items:center;padding:6px;border-bottom:1px solid #ffffff12}.fd-track input{accent-color:#3b82f6}.fd-status{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.6 monospace;margin:8px 0 0}.fd-panel .fd-quality-detail[hidden]{display:none}.fd-panel small{display:block;color:#9ca3af;margin:8px 0}.fd-panel .fd-quality-detail{margin:5px 0 0;font-size:12px;line-height:1.5;overflow-wrap:anywhere}.fd-toast{position:fixed;z-index:2147483647;right:18px;bottom:65px;max-width:440px;padding:12px;background:#111827;border:1px solid #64748b;border-radius:8px;color:white;font:13px system-ui}.fd-settings{position:fixed;right:16px;bottom:16px;z-index:10000}`;document.head.append(css);const s=btn('aria2 设置',settings,'fd-btn fd-settings');s.dataset.fdAria2='1';document.body.append(s);const schedule=()=>{clearTimeout(scanTimer);scanTimer=setTimeout(scan,100);};new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});setInterval(scan,1200);scan();}
  GM_registerMenuCommand('aria2 设置',settings);
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();
