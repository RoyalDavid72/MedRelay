"use strict";
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const path=require('node:path');
const kinds={
  facilities:['code','name'],
  products:['code','name','strength','form'],
  policies:['facility','product','reserve','leadDays'],
  batches:['facility','product','lot','expiry','quantity'],
  demand:['facility','product','date','quantity'],
  inbound:['ref','facility','product','lot','arrival','expiry','quantity'],
  routes:['from','to','days']
};
const keys={facilities:['code'],products:['code'],policies:['facility','product'],batches:['facility','product','lot'],demand:['facility','product','date'],inbound:['ref'],routes:['from','to']};
const today=()=>new Date().toISOString().slice(0,10);
const plus=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+86400000*n).toISOString().slice(0,10);
function fail(message,status=400){throw Object.assign(new Error(message),{status});}
function date(v){return /^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&plus(v,0)===v;}
function parseCsv(text){
  const rows=[];let row=[],field='',state=0;
  text=String(text??'').replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')+'\n';
  for(const c of text){
    if(state===1){if(c==='"')state=2;else field+=c;continue;}
    if(state===2&&c==='"'){field+='"';state=1;continue;}
    if(c===','||c==='\n'){
      row.push(field.trim());field='';state=0;
      if(c==='\n'){if(row.some(Boolean))rows.push(row);row=[];}
    }else if(state===2)fail('Unexpected text after a quoted CSV field.');
    else if(c==='"'){if(field)fail('Unexpected quote in CSV field.');state=1;}
    else field+=c;
  }
  if(state)fail('Unclosed CSV quote.');
  return rows;
}
function clean(kind,record,db){
  const fields=kinds[kind];
  if(!fields||!record||typeof record!=='object'||Array.isArray(record))fail('Unknown record type.');
  if(Object.keys(record).some(k=>!fields.includes(k)))fail('Unexpected field.');
  const o={};
  for(const key of fields){
    const raw=record[key];
    if(!['string','number'].includes(typeof raw))fail('Missing or invalid '+key+'.');
    const v=String(raw).trim();
    if(!v||v.length>120)fail('Missing or too long: '+key+'.');
    if(['quantity','reserve','leadDays','days'].includes(key)){
      if(!/^\d+$/.test(v)||+v>(key==='days'||key==='leadDays'?90:1000000))fail('Invalid integer for '+key+'.');
      o[key]=+v;
    }else if(['date','arrival','expiry'].includes(key)){
      if(!date(v))fail('Use a valid YYYY-MM-DD for '+key+'.');
      o[key]=v;
    }else if(['code','facility','product','from','to','lot','ref'].includes(key)){
      if(!/^[a-z\d_.-]{1,40}$/i.test(v))fail('Use 1-40 letters, numbers, dots, dashes, or underscores for '+key+'.');
      o[key]=v.toUpperCase();
    }else o[key]=v;
  }
  const exists=(kind,code)=>db.prepare('SELECT 1 FROM records WHERE kind=? AND id=?').get(kind,code);
  for(const k of ['facility','from','to'])if(o[k]&&!exists('facilities',o[k]))fail('Unknown facility '+o[k]+'.');
  if(o.product&&!exists('products',o.product))fail('Unknown product '+o.product+'.');
  if(o.from&&o.from===o.to)fail('A route must connect two different facilities.');
  if(o.arrival&&o.expiry<o.arrival)fail('Expiry must not precede arrival.');
  if(kind==='demand'&&o.date>today())fail('Demand must be historical, not future-dated.');
  return o;
}
function openStore(filename){
  if(filename!==':memory:')fs.mkdirSync(path.dirname(filename),{recursive:true});
  const db=new DatabaseSync(filename);
  if(filename!==':memory:')db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT NOT NULL,actor TEXT NOT NULL,role TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL);");
  const get=(kind,id)=>{const r=db.prepare('SELECT payload FROM records WHERE kind=? AND id=?').get(kind,id);return r?JSON.parse(r.payload):null;};
  function snapshot(){
    const result=Object.fromEntries([...Object.keys(kinds),'transfers'].map(k=>[k,[]]));
    for(const r of db.prepare('SELECT kind,payload FROM records ORDER BY kind,id').all())result[r.kind].push(JSON.parse(r.payload));
    return result;
  }
  function put(kind,id,record){
    db.prepare('INSERT INTO records(kind,id,payload) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload').run(kind,id,JSON.stringify(record));
    return record;
  }
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const output=fn();db.exec('COMMIT');return output;}catch(e){db.exec('ROLLBACK');throw e;}
  }
  function save(kind,input){
    const record=clean(kind,input,db), id=keys[kind].map(k=>record[k]).join('|');
    if(kind==='batches'){
      const existing=get(kind,id);
      const reserved=snapshot().transfers.filter(t=>t.status==='approved'&&t.from===record.facility&&t.product===record.product&&t.lot===record.lot).reduce((n,t)=>n+t.quantity,0);
      if(record.quantity<reserved||(reserved&&existing.expiry!==record.expiry))fail('This update conflicts with approved stock reservations.',409);
    }
    return put(kind,id,record);
  }
  function importCsv(kind,text){
    const fields=kinds[kind];if(!fields)fail('Unknown CSV record type.');
    const [header,...rows]=parseCsv(text);
    if(!header||header.length!==fields.length||new Set(header).size!==fields.length||!fields.every(k=>header.includes(k)))fail('CSV columns: '+fields.join(', ')+'.');
    if(!rows.length||rows.length>1000)fail('Upload 1 to 1,000 data rows.');
    return transaction(()=>rows.map((row,i)=>{
      try{
        if(row.length!==header.length)fail('Incorrect number of columns.');
        return save(kind,Object.fromEntries(header.map((key,j)=>[key,row[j]])));
      }catch(e){fail('CSV row '+(i+2)+': '+e.message,e.status||400);}
    }));
  }
  function remove(kind,input){
    const keyFields=keys[kind];
    if(!keyFields||!input||typeof input!=='object'||Array.isArray(input))fail('Unknown record type.');
    const values=keyFields.map(k=>{
      const v=String(input[k]??'').trim();
      if(!v)fail('Missing '+k+'.');
      return ['date','arrival','expiry'].includes(k)?v:v.toUpperCase();
    });
    const id=values.join('|');
    return transaction(()=>{
      const s=snapshot();
      if(kind==='batches'){
        const [facility,product,lot]=values;
        if(s.transfers.some(t=>t.status==='approved'&&t.from===facility&&t.product===product&&t.lot===lot))fail('Cannot delete a batch with an active transfer reservation.',409);
      }
      if(kind==='facilities'){
        const [code]=values;
        const used=['policies','batches','demand','inbound'].some(k=>s[k].some(r=>r.facility===code))||s.routes.some(r=>r.from===code||r.to===code)||s.transfers.some(t=>t.status==='approved'&&(t.from===code||t.to===code));
        if(used)fail('Remove dependent records before deleting facility '+code+'.',409);
      }
      if(kind==='products'){
        const [code]=values;
        const used=['policies','batches','demand','inbound'].some(k=>s[k].some(r=>r.product===code))||s.transfers.some(t=>t.status==='approved'&&t.product===code);
        if(used)fail('Remove dependent records before deleting medicine '+code+'.',409);
      }
      const info=db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind,id);
      if(!info.changes)fail('Record not found.',404);
      return {deleted:true,id};
    });
  }
  function logAudit({actor='system',role='system',action,detail=''}){
    db.prepare('INSERT INTO audit_log(ts,actor,role,action,detail) VALUES(?,?,?,?,?)').run(new Date().toISOString(),String(actor),String(role),String(action),String(detail).slice(0,500));
  }
  function listAudit(limit=50){
    const n=Math.max(1,Math.min(200,Math.round(Number(limit)||50)));
    return db.prepare('SELECT id,ts,actor,role,action,detail FROM audit_log ORDER BY id DESC LIMIT ?').all(n);
  }
  function exportBackup(){
    return {version:1,exportedAt:new Date().toISOString(),records:snapshot()};
  }
  function restoreBackup(backup){
    if(!backup||typeof backup!=='object'||!backup.records||typeof backup.records!=='object')fail('Invalid backup payload.');
    const order=['facilities','products','policies','batches','demand','inbound','routes'];
    return transaction(()=>{
      db.exec('DELETE FROM records');
      let total=0;
      for(const k of order){
        const rows=backup.records[k];
        if(rows===undefined)continue;
        if(!Array.isArray(rows))fail('Invalid array for '+k+'.');
        for(const r of rows){save(k,r);total++;}
      }
      if(Array.isArray(backup.records.transfers)){
        for(const t of backup.records.transfers){
          if(!t||typeof t.id!=='string'||!t.id)fail('Invalid transfer in backup.');
          put('transfers',t.id,t);
          total++;
        }
      }
      return {restored:total};
    });
  }
  return {db,get,put,snapshot,transaction,save,importCsv,remove,logAudit,listAudit,exportBackup,restoreBackup};
}
module.exports={kinds,openStore,plus,today,fail,parseCsv};
