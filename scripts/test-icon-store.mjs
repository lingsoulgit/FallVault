import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import ts from 'typescript';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'fallvault-icon-store-'));
const root = path.join(temporary, 'icons');
const png = (value) => Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.from([value])]);
const data = (value) => `data:image/png;base64,${png(value).toString('base64')}`;
const name = (bytes) => `icon_${createHash('sha256').update(bytes).digest('hex')}.png`;
const hash = (value) => name(png(value));
let nextId=0,nextLease=0,rows=[],calls=[],preparedCalls=[],failWrite=false,changes=0,onFetch;
let active=0,maxActive=0;
const verifiedCalls=[];
const metadata=new Map(),leases=new Map(),responses=new Map();
const ui={entries:[],favorites:[],trashEntries:[],searchQuery:'keep'};
const db={
  async select(sql,args=[]) {
    if (sql.includes('LEFT JOIN app_metadata')) return rows.filter(r=>r.id===args[0]).map(r=>({...r,attempt:metadata.get(`icon_recovery:${r.id}`)}));
    if (sql.includes('SELECT DISTINCT icon_file')) return [...new Set(rows.filter(r=>r.icon===args[0] && r.icon_file).map(r=>r.icon_file))].map(icon_file=>({icon_file}));
    if (sql.includes('WHERE domain=?')) return rows.filter(r=>r.domain===args[0] && r.icon_file).map(r=>({...r}));
    if (sql.includes("WHERE icon LIKE")) return rows.filter(r=>/^https?:/.test(r.icon)).map(r=>({...r}));
    if (sql.includes('FROM entries')) return rows.map(r=>({...r}));
    throw new Error(sql);
  },
  async execute(sql,args=[]) {
    if (sql.startsWith('INSERT OR REPLACE INTO app_metadata')) {for(const r of rows.filter(r=>r.icon===args[1] && r.icon_file===args[2])) metadata.set(`icon_recovery:${r.id}`,args[0]);return {};}
    if (sql.startsWith('DELETE FROM app_metadata')) {metadata.delete(args[0]);return {};}
    if (failWrite) {failWrite=false;throw new Error('simulated DB failure');}
    if (sql.startsWith('INSERT INTO entries')) {
      const columns=sql.match(/entries \(([^)]+)\)/)[1].split(',').map(c=>c.trim());
      const row={id:++nextId,deleted_at:null,...Object.fromEntries(columns.slice(0,args.length).map((column,i)=>[column,args[i]]))};rows.push(row);return {lastInsertId:row.id};
    }
    if (sql.startsWith('UPDATE entries SET title')) {const row=rows.find(r=>r.id===args.at(-1));Object.assign(row,{website:args[4],domain:args[5],icon:args[7],icon_file:args[8]});return {};}
    if (sql.startsWith('UPDATE entries SET icon_file=')) {const row=rows.find(r=>r.id===args[1] && r.icon_file===args[2]);if(row) row.icon_file=args[0];return {rowsAffected:row?1:0};}
    if (sql.startsWith('DELETE FROM entries')) {rows=rows.filter(r=>!(r.id===args[0] && r.deleted_at));return {};}
    if (sql.includes('entry_tags')) return {};
    throw new Error(sql);
  },
};
const invoke=async(command,args)=>{
  if(command==='store_icon_data') {
    preparedCalls.push({...args,candidates:[...(args.candidates||[])]});
    const bytes=Buffer.from(args.data.split(',')[1],'base64'),icon=name(bytes),target=path.join(args.root,icon);
    await fs.mkdir(args.root,{recursive:true});
    const old=await fs.readFile(target).catch(()=>null);
    if(old && !old.equals(bytes) && !args.repair) throw new Error('corrupt target');
    await fs.writeFile(target,bytes);const lease=++nextLease;leases.set(lease,icon);return {icon,lease};
  }
  if(command==='read_local_icon' || command==='read_icon_preview') {
    const bytes=await fs.readFile(command==='read_icon_preview'?args.path:path.join(args.root,args.icon));
    if(command==='read_local_icon' && name(bytes)!==args.icon) throw new Error('checksum mismatch');
    return `data:image/png;base64,${bytes.toString('base64')}`;
  }
  if(command==='release_icon_lease') {leases.delete(args.lease);return;}
  if(command==='collect_unused_icons') {
    const used=new Set(rows.map(r=>path.basename(r.icon_file||''))),pinned=new Set(leases.values());
    for(const file of await fs.readdir(args.root)) if(/^icon_/.test(file)&&!used.has(file)&&!pinned.has(file)) await fs.rm(path.join(args.root,file),{force:true});return [];
  }
  if(command==='normalize_icon_assets') return {errors:[],replacements:[]};
  if(command==='prefer_icon_asset') {for(const r of rows) if(args.names.includes(r.icon_file))r.icon_file=args.icon;return args.names.map(old=>[old,args.icon]);}
  if(command==='commit_icon_recovery') {
    const ids=[];for(const row of rows) if(row.icon===args.source&&row.icon_file===args.previous){row.icon_file=args.file;ids.push(row.id);metadata.delete(`icon_recovery:${row.id}`);}return ids;
  }
  if(command==='fetch_icon_image' || command==='fetch_verified_favicon') {
    if(command==='fetch_verified_favicon') {verifiedCalls.push({...args});args={...args,url:`verified:${args.provider}:${args.domain}`};}
    calls.push(args.url);active++;maxActive=Math.max(maxActive,active);
    try {await new Promise(resolve=>setTimeout(resolve,12));await onFetch?.(args.url);const result=responses.get(args.url);if(result instanceof Error)throw result;return responses.has(args.url)?result:data(1);}finally{active--;}
  }
  throw new Error(command);
};
globalThis.__iconTest={db,invoke,root,changed:()=>changes++,patch:update=>Object.assign(ui,update(ui))};
try {
  const bundle=await build({stdin:{contents:`export * from './src/lib/iconStore';`,resolveDir:process.cwd(),loader:'ts'},bundle:true,platform:'node',format:'esm',write:false,
    plugins:[{name:'boundaries',setup(plugin){
      plugin.onResolve({filter:/.*/},({path:name})=>{
        if(name==='@tauri-apps/api/core')return {path:'core',namespace:'mock'};
        if(name.endsWith('/mediaPaths'))return {path:'media',namespace:'mock'};
        if(name.endsWith('/dbPath'))return {path:'path',namespace:'mock'};
        if(name.endsWith('/vaultChange'))return {path:'changed',namespace:'mock'};
        if(name.endsWith('/stores/appStore'))return {path:'ui',namespace:'mock'};
        if(name==='./db')return {path:'db',namespace:'mock'};
      });
      plugin.onLoad({filter:/.*/,namespace:'mock'},({path:name})=>({loader:'js',contents:{
        core:'export const invoke=(...a)=>globalThis.__iconTest.invoke(...a);export const convertFileSrc=p=>p;',
        media:'export const getIconsDir=async()=>globalThis.__iconTest.root;',path:"export const getDbPath=async()=>'sqlite:test';",
        db:'export const getDb=()=>globalThis.__iconTest.db;',changed:'export const markVaultChanged=()=>globalThis.__iconTest.changed();',
        ui:'export const useAppStore={setState:update=>globalThis.__iconTest.patch(update)};',
      }[name]}));
    }}]});
  const bundleUrl=`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`;
  let store=await import(bundleUrl);
  const source=await fs.readFile(new URL('../src/lib/db.ts',import.meta.url),'utf8');
  const ast=ts.createSourceFile('db.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
  const functions=ast.statements.filter(node=>ts.isFunctionDeclaration(node)&&['createEntry','updateEntry','permanentlyDeleteEntry'].includes(node.name?.text));
  const code=ts.transpileModule(functions.map(node=>node.getText(ast)).join('\n'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const api={};vm.runInNewContext(code,{exports:api,console,getDb:()=>db,getMasterKey:()=>({}),encryptField:async(_key,value)=>value,markVaultChanged:()=>changes++,getWebsiteDomain:(url)=>new URL(url).hostname.replace(/^www\./,''),getEntryById:async id=>rows.find(r=>r.id===id),...store});
  await fs.mkdir(root,{recursive:true});
  const entry=(icon='https://icons.example/a')=>({title:'account',website:'https://www.example.com/path',icon,username:'',password:'',notes:'',folder_id:null,is_favorite:false});
  const a=await api.createEntry(entry(),[],'start',data(1),[data(2)]);await store.recoverStoredIcons();
  assert.equal(rows[0].icon,'https://icons.example/a');assert.equal(rows[0].icon_file,hash(1));assert.equal(rows[0].domain,'example.com');assert.equal(calls.length,0);
  assert.deepEqual(preparedCalls.at(-1).candidates,[data(2)]);
  const b=await api.createEntry(entry('https://other.example/b'),[],'start',data(1));await store.recoverStoredIcons();
  assert.equal((await fs.readdir(root)).length,1,'source URLs can differ while the file remains shared');
  rows.find(r=>r.id===a).deleted_at='trash';await api.permanentlyDeleteEntry(a);assert.equal((await fs.readdir(root)).length,1);
  rows.find(r=>r.id===b).deleted_at='trash';const cached=await store.getCachedIcons('https://example.com');assert.equal(cached.length,1,'trash retains local cache references');
  await api.updateEntry(b,{...entry('https://new.example/b'),icon_file:hash(1)},[],data(2));await store.recoverStoredIcons();
  assert.equal(rows[0].icon,'https://new.example/b');assert.equal(rows[0].icon_file,hash(2));assert.equal((await fs.readdir(root)).includes(hash(1)),false);
  failWrite=true;await assert.rejects(api.createEntry(entry(),[],'start',data(3)),/simulated DB failure/);assert.equal((await fs.readdir(root)).includes(hash(3)),false);
  const before=calls.length;const selected=[data(5),data(5),'https://do-not-fetch'];const preparing=store.prepareIconForSave(data(4),undefined,selected);selected.push(data(6));const snap=await preparing;
  assert.deepEqual(preparedCalls.at(-1).candidates,[data(5)]);await store.finishIconSave(snap,false);assert.equal(calls.length,before);
  assert.equal((await store.prepareIconForSave('domain-initial',undefined,[data(2)])).icon_file,'');
  const legacyUrl='https://legacy.example/icon';rows.push({id:++nextId,icon:legacyUrl,icon_file:'',domain:'legacy.example',deleted_at:null},{id:++nextId,icon:legacyUrl,icon_file:'',domain:'legacy.example',deleted_at:'trash'});responses.set(legacyUrl,data(7));
  ui.entries=rows.filter(r=>!r.deleted_at).map(r=>({...r}));ui.trashEntries=rows.filter(r=>r.deleted_at).map(r=>({...r}));
  await store.initializeIconStore();await store.recoverStoredIcons();assert.equal(calls.filter(url=>url===legacyUrl).length,1);
  assert.ok(rows.filter(r=>r.icon===legacyUrl).every(r=>r.icon_file===hash(7)));assert.ok(ui.trashEntries.some(r=>r.icon===legacyUrl&&r.icon_file===hash(7)));
  const alternate={id:++nextId,icon:'https://alternate.example/icon',icon_file:hash(7),domain:'alternate.example',deleted_at:null};rows.push(alternate);ui.entries.push({...alternate});
  await fs.writeFile(path.join(root,hash(7)),Buffer.from('corrupted'));const recovery=await store.recoverEntryIcon(rows.find(r=>r.icon===legacyUrl).id);
  assert.equal(recovery.icon_file,hash(7));assert.equal((await fs.readFile(path.join(root,hash(7)))).equals(png(7)),true);assert.ok(ui.entries.find(r=>r.icon===legacyUrl).icon_revision);
  assert.equal(ui.entries.find(r=>r.id===alternate.id).icon_revision,recovery.icon_revision,'all references to an exactly restored shared file must reload');
  assert.equal(alternate.icon,'https://alternate.example/icon');
  const afterRepair=calls.length;await store.recoverStoredIcons();assert.equal(calls.length,afterRepair,'valid files never cause recovery requests');
  for(let i=0;i<8;i++){const url=`https://batch.example/${i}`;rows.push({id:++nextId,icon:url,icon_file:'',domain:'batch.example',deleted_at:null});responses.set(url,data(10+i));}
  await store.recoverStoredIcons();assert.equal(maxActive,5,'recovery has five bounded workers even with eight queued tasks');
  const failedUrl='https://failed.example/icon';rows.push({id:++nextId,icon:failedUrl,icon_file:'',domain:'failed.example',deleted_at:null});responses.set(failedUrl,new Error('offline'));
  await store.recoverStoredIcons();store=await import(bundleUrl+'#reload');await store.recoverStoredIcons();assert.equal(calls.filter(url=>url===failedUrl).length,1,'failure cooldown survives an app/module restart');
  const changedUrl='https://changed.example/icon';const changed={id:++nextId,icon:changedUrl,icon_file:'',domain:'changed.example',deleted_at:'trash'};rows.push(changed);responses.set(changedUrl,data(30));onFetch=url=>{if(url===changedUrl){changed.icon='https://replacement.example/icon';changed.icon_file='';}};
  await store.recoverEntryIcon(changed.id);onFetch=undefined;assert.equal(changed.icon,'https://replacement.example/icon');assert.equal(changed.icon_file,'');assert.equal((await fs.readdir(root)).includes(hash(30)),false,'a late recovery may not overwrite a changed entry or leak a file');
  const placeholder={id:++nextId,icon:'https://www.google.com/s2/favicons?domain=navicat.com&sz=128',icon_file:'',domain:'navicat.com',deleted_at:null};rows.push(placeholder);
  responses.set('verified:google:navicat.com',null);await store.recoverEntryIcon(placeholder.id);
  assert.equal(placeholder.icon_file,'','a provider placeholder must not become a historical local icon');
  assert.deepEqual(verifiedCalls.at(-1),{provider:'google',domain:'navicat.com'});
  const horse={id:++nextId,icon:'https://icon.horse/icon/legacy.example/128',icon_file:'',domain:'legacy.example',deleted_at:null};rows.push(horse);
  responses.set(horse.icon+'?fallback=404',data(18));await store.recoverEntryIcon(horse.id);
  assert.equal(calls.at(-1),horse.icon+'?fallback=404');assert.equal(horse.icon_file,hash(18));
  assert.equal(leases.size,0);assert.equal(ui.searchQuery,'keep');assert.ok(changes>0);
  console.log('PASS icon store: separate source/file/domain, snapshots, shared/trash GC, URL migration, corrupt-file repair, bounded deduped requests, persistent cooldown and stale-result protection');
}catch(error){console.error(error.stack?.replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/g,'[icon test bundle]')||error);process.exitCode=1;}
finally{delete globalThis.__iconTest;assert.ok(path.resolve(temporary).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(temporary,{recursive:true,force:true});}
