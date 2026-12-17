import { configuredStations, stationStartDate, withStationRollout } from '../src/station-rollout.js';
import { prepareStationRollout } from './station-rollout.mjs';
import { getEffectivePricing } from '../src/accounting-engine.js';
import { createClient } from '@supabase/supabase-js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { accountingTiming, loadSources } from './integrations.mjs';
import { initialState, ensureCurrentReports, reconcileSources } from './state.mjs';
import { runAction } from './service.mjs';
import { launchStatus } from './launch.mjs';
import { persistPumpPhoto } from './photo-storage.mjs';
import { posEnabled, refreshPosEvidence } from './pos-redemptions.mjs';
import { loadState, statePatch } from './storage.mjs';

const fail=(message,status=503)=>Object.assign(new Error(message),{status});
export const BUCKET='fueltech-pilot-photos';
let sharedDatabase, sharedDatabaseUrl, sharedDatabaseKey;
export function pilotDatabase() {
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY||process.env.SUPABASE_SECRET_KEY;
  if(!key) throw fail('The Accounting server connection has not been configured.');
  const url=process.env.SUPABASE_URL||'https://chqinknijqtixeenhtvu.supabase.co';
  if(!sharedDatabase||url!==sharedDatabaseUrl||key!==sharedDatabaseKey){
    sharedDatabase=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
    sharedDatabaseUrl=url;sharedDatabaseKey=key;
  }
  return sharedDatabase;
}
export async function configuration(db=pilotDatabase(),{signal}={}) {
  let query=db.from('fueltech_pilot_config').select('mode,start_date,storage_version').eq('branch','Liloan').single();
  if(signal)query=query.abortSignal(signal);
  const {data,error}=await query;
  if(error) throw Object.assign(fail('Pilot preparation is not installed. The existing app remains available.'),{code:error.code});
  return withStationRollout(data);
}
// The all-stations Admin page uses the regular report endpoint. Liloan decisions
// must update the live state and its canonical report together, or the next
// station refresh overwrites the approval with the old pending request.
export async function saveLivePilotCorrection(db,session,report,operation) {
  if(session.role!=='Admin'||!['save','correction-decision'].includes(operation)||!['approved','rejected'].includes(report.correctionRequest?.status))return null;
  const config=await configuration(db);
  if(config.mode!=='live'||!configuredStations(config).includes(report.branch)||report.date<stationStartDate(config,report.branch))return null;
  return execute(session,{mode:'live',startDate:config.start_date,route:'/api/reports/save',input:{report,operation:'correction-decision'},mutationId:randomUUID()},{db});
}
// The existing Admin screen must refresh approved vouchers and delayed payment
// notifications too; importing cannot depend on a cashier opening the pilot.
export async function refreshLivePilotSources(db,session,{forceSources=false}={}) {
  if(!['Admin','Approver'].includes(session.role)&&!configuredStations(withStationRollout({mode:'live',start_date:'2026-10-03'})).includes(session.branch))return;
  const config=await db.from('fueltech_pilot_config').select('mode,start_date').eq('branch','Liloan').maybeSingle();
  if(config.error)throw fail('Unable to verify Liloan source configuration.');
  if(config.data?.mode!=='live')return;
  const saved=await db.from('fueltech_pilot_state').select('revision').eq('mode','live').maybeSingle();
  if(saved.error)throw fail('Unable to verify Liloan source records.');
  if(!saved.data)return;
  await execute(session,{mode:'live',startDate:config.data.start_date,route:'/api/realtime/config',mutationId:randomUUID()},{db,forceSources,cacheState:true});
  return true;
}
async function allRows(query) {
  const rows=[];
  for(let offset=0;;offset+=1000) {
    const {data,error}=await query().range(offset,offset+999);
    if(error) throw fail('Unable to verify saved station records.');
    rows.push(...data);if(data.length<1000)return rows;
  }
}

async function storeProjection(db, config, session, input, revision) {
  const scope=JSON.stringify([config.mode,config.start_date,session.role,session.branch||'']);
  const since=Number(input.sinceRevision);
  let keys;
  if(input.storeScope===scope&&Number.isSafeInteger(since)&&since>=0&&since<=revision) {
    if(since===revision) keys=new Set();
    else {
      const changes=await db.rpc('fueltech_pilot_changes_v2',{p_mode:config.mode,p_since:since,p_through:revision});
      if(changes.error||!changes.data)throw fail('Unable to verify changed station records.');
      // A root or POS change can affect totals for reports outside the changed keys.
      if(!changes.data.full)keys=new Set(changes.data.keys);
    }
  }
  return {keys,metadata:{storeRevision:revision,storeScope:scope,delta:keys!==undefined}};
}

export async function execute(session,envelope,{db=pilotDatabase(),cvClient,posRead,posEnv=process.env,forceSources=false,backupPhoto,attempt=0,photoUploads=new Map(),cacheState=db===sharedDatabase,packAdminSnapshot=false}={}) {
  if(!['Admin','Approver','Cashier','Manager'].includes(session.role)) throw fail('Invalid station role.',403);
  const config=await configuration(db);
  if(['Cashier','Manager'].includes(session.role)&&!configuredStations(config).includes(session.branch)) throw fail('This station is not enabled.',403);
  if(config.mode==='disabled') throw fail('The Liloan pilot has not been enabled.',423);
  if(process.env.VERCEL_ENV==='preview'&&config.mode!=='shadow') throw fail('Preview deployments may only use trial records.',423);
  if(envelope.mode!==config.mode||envelope.startDate!==config.start_date) throw fail('Pilot configuration changed. Reload the page.',409);
  const {route,input={},mutationId}=envelope;
  const requiresFresh=route==='/api/demo/cash-check'||(route==='/api/reports/save'&&input.operation==='submit');
  // Pump evidence and delivered stock do not depend on payment, voucher or
  // POS records. Keep these actions independent of unrelated source imports;
  // cash checks and submission still verify the current financial sources.
  const physicalEntryOnly=['/api/demo/photo','/api/demo/pump-reading','/api/demo/midshift-reading','/api/demo/temporary-price-reading','/api/demo/pump-report','/api/demo/delivery-save','/api/demo/deposit-receipt'].includes(route);
  // Only Liloan imports POS redemptions. A different station must not wait for
  // its full evidence/history import just to load, photograph or save a shift.
  // Admin and Approver still need the complete, current all-station view.
  const usesPos=(!physicalEntryOnly||forceSources)&&(['Admin','Approver'].includes(session.role)||session.branch==='Liloan');
  const readOnly=['/api/store/load','/api/prices/load','/api/realtime/config','/api/reports/lease','/api/demo/pump-report','/api/demo/cv-status','/api/demo/deposits','/api/demo/audit','/api/admin/system-health'].includes(route);
  if(!/^\/api\/(demo\/|store\/|prices\/|reports\/|realtime\/|admin\/)/.test(route||'')||!/^\w{8}-\w{4}-4\w{3}-[89ab]\w{3}-\w{12}$/i.test(mutationId||'')) throw fail('Invalid pilot request.',400);
  const adminRead=session.role==='Admin'&&!forceSources;
  if(adminRead&&route==='/api/realtime/config'&&config.storage_version===2) return {enabled:false};
  const committedAdminStore=adminRead&&config.storage_version===2&&route==='/api/store/load'&&input.paged===true;
  const committedAdminHealth=adminRead&&config.storage_version===2&&route==='/api/admin/system-health';
  const hash=createHash('sha256').update(JSON.stringify({role:session.role,branch:session.branch,...envelope})).digest('hex');
  const receipt=readOnly?{data:null}:await db.from('fueltech_pilot_receipts').select('request_hash,result').eq('mode',config.mode).eq('mutation_id',mutationId).maybeSingle();
  if(receipt.error) throw fail('Unable to verify the save receipt.');
  if(receipt.data&&!readOnly) {
    if(receipt.data.request_hash!==hash) throw fail('This save ID was already used for different data.',409);
    return receipt.data.result;
  }
  const incremental=config.storage_version===2;
  const loaded=incremental?{data:await loadState(db,config.mode,{audit:route==='/api/demo/audit',before:input.before??null,cache:cacheState,readOnly:committedAdminStore||committedAdminHealth})}:await db.from('fueltech_pilot_state').select('revision,data').eq('mode',config.mode).maybeSingle();
  if(loaded.error) throw fail('Unable to load the pilot records.');
  let storeRevision=loaded.data?.revision||0;
  let state=loaded.data?.data;
  if(state&&(state.mode!==config.mode||state.startDate!==config.start_date)) throw fail('Cutover differs from saved pilot records. Restore or review configuration before continuing.');
  // The Admin dashboard reads the same committed report projection without
  // running a source import or transaction for every page of its history.
  if(state&&committedAdminStore) {
    const {keys,metadata}=await storeProjection(db,config,session,input,storeRevision);
    const request=packAdminSnapshot&&!input.after?{...input,paged:false}:input;
    const {result}=await runAction(state,session,route,request,{storeChangedKeys:keys,committedRead:true});
    return {...result,...metadata};
  }
  if(state&&committedAdminHealth) {
    const {result}=await runAction(state,session,route,input,{committedRead:true});
    return result;
  }
  if(!state) {
    const launch=await launchStatus(db,config);
    if(!launch.ready) throw fail(launch.timeReached?'Complete the preceding Shift 3 pump and tank closing readings in the existing app first.':`New Liloan reports begin ${config.start_date} at 4:00 a.m. Manila time.`,423);
    const [reports,prices]=await Promise.all([
      allRows(()=>db.from('fueltech_reports').select('report_key,branch,data').eq('branch','Liloan').order('report_key')),
      allRows(()=>db.from('fueltech_price_book').select('*').eq('branch','Liloan').order('effective_date').order('coverage').order('shift_id')),
    ]);
    // Official cutover may not overwrite an already started shift.
    if(config.mode==='live'&&reports.some(r=>r.data.date>=config.start_date)) throw fail('A report already exists at or after cutover. Review the station boundary before activation.',409);
    state=initialState(reports,prices,config);
  }
  const before=structuredClone(state);
  const seedPrices={};
  if(config.stationStarts&&!state.rolloutVersion){
    const rows=await allRows(()=>db.from('fueltech_price_book').select('*').in('branch',configuredStations(config).filter(b=>b!=='Liloan')).order('branch').order('effective_date').order('coverage').order('shift_id'));
    const books={};
    for(const row of rows){books[row.branch]||={};books[row.branch][row.coverage==='Shift'?`${row.effective_date}__${row.shift_id}`:row.effective_date]=row.prices;}
    for(const branch of configuredStations(config).filter(b=>b!=='Liloan'))seedPrices[branch]={[stationStartDate(config,branch)]:getEffectivePricing(books,branch,stationStartDate(config,branch),'shift-1').prices};
  }
  prepareStationRollout(state,config,seedPrices);
  ensureCurrentReports(state);
  if(forceSources||route==='/api/demo/cv-status'||requiresFresh||(!physicalEntryOnly&&(!state.sourcesVerifiedAt||Date.now()-Date.parse(state.sourcesVerifiedAt)>60000))) {
    if(!cvClient) {
      if(!process.env.FUELTECH_CV_SERVICE_ROLE_KEY||!process.env.FUELTECH_CV_URL) throw fail('The server CV connection has not been configured.');
      cvClient=createClient(process.env.FUELTECH_CV_URL,process.env.FUELTECH_CV_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
    }
    const sources=await loadSources(db,cvClient,state.startDate,accountingTiming(new Date().toISOString()).date,{branches:configuredStations(state),stationStarts:state.stationStarts});
    reconcileSources(state,sources);
  }
  if(usesPos){
    try{await refreshPosEvidence(state,{enabled:posEnabled(config.mode,posEnv),read:posRead,force:requiresFresh,hydrate:incremental?async dates=>{
      const result=await db.rpc('fueltech_pilot_load_pos_window',{p_mode:config.mode,p_dates:dates});
      if(result.error)throw fail('Unable to load saved POS evidence.');
      if(!result.data||result.data.revision!==storeRevision)throw Object.assign(fail('Station records changed during payment verification. Retry the check.',409),{code:'POS_SNAPSHOT_CHANGED',retryableConflict:true,saveUncertain:false});
      // Compare changed evidence with the same revision the action loaded.
      // Outside-window documents and their ID order remain untouched.
      before.posRedemptionSync=structuredClone(result.data.data);
      return result.data.data;
    }:undefined});}catch(error){
      if(error.code==='POS_SNAPSHOT_CHANGED'&&attempt<4)return execute(session,envelope,{db,cvClient,posRead,posEnv,forceSources,backupPhoto,attempt:attempt+1,photoUploads,cacheState});
      throw error;
    }
  }
  const outcome=await runAction(state,session,route,input,{mutationId,uploadPhoto:(path,image,context)=>{
    const digest=createHash('sha256').update(image).digest('hex'),prior=photoUploads.get(path);
    if(prior){
      if(prior.digest!==digest)throw fail('This capture changed while saving. Retry with the original photo.',409);
      return prior.promise;
    }
    const promise=persistPumpPhoto(db,path,image,context,backupPhoto);
    photoUploads.set(path,{digest,promise});
    promise.catch(()=>photoUploads.delete(path));
    return promise;
  }});
  if(!loaded.data||outcome.changed||!isDeepStrictEqual(before,JSON.parse(JSON.stringify(outcome.state)))) {
    const persisted=JSON.parse(JSON.stringify(outcome.state));
    const patch=incremental?statePatch(loaded.data?before:{},persisted):null;
    // Projection-only polling timestamps do not change a stored document.
    // Read requests must not acquire the global commit lock or emit a realtime
    // signal for an empty patch. Mutations still commit their idempotent receipt.
    const needsCommit=!readOnly||!loaded.data||!patch||patch.upserts.length||patch.removals.length||patch.audit.length;
    const saved=needsCommit?await db.rpc(incremental?'fueltech_pilot_try_commit_v2':'fueltech_pilot_commit',{p_mode:config.mode,p_revision:loaded.data?.revision||0,p_mutation:mutationId,p_hash:hash,...(incremental?{p_patch:patch}:{p_data:persisted}),p_result:readOnly?{ok:true}:outcome.result}):{data:outcome.result};
    // Re-read and revalidate after aggregate contention. Per-report/nozzle checks still
    // reject stale edits; a concurrent refresh must not make saved reports disappear.
    const conflict=(incremental&&needsCommit&&saved.data?.committed===false)||['PT409','40001'].includes(saved.error?.code);
    if(conflict&&attempt<4) {
      await new Promise(resolve=>setTimeout(resolve,75*2**attempt+Math.floor(Math.random()*125)));
      return execute(session,envelope,{db,cvClient,posRead,posEnv,forceSources,backupPhoto,attempt:attempt+1,photoUploads,cacheState});
    }
    if(incremental&&needsCommit&&!saved.error&&!conflict&&(saved.data?.committed!==true||!Number.isSafeInteger(saved.data.revision)))throw fail('The save could not be verified. Retry with the same request.');
    if(saved.error) console.error('Pilot commit failed',{code:saved.error.code,message:saved.error.message});
    if(saved.error||conflict) throw Object.assign(fail(conflict?'Another device saved first. Your changes are kept on this device. Load the saved shift before retrying.':'The save could not be verified. Retry with the same request.',conflict?409:503),conflict?{retryableConflict:true,saveUncertain:false}:{});
    if(needsCommit)storeRevision=incremental?saved.data.revision:storeRevision+1;
    if(!readOnly)return incremental?saved.data.result:saved.data;
  }
  if(incremental&&route==='/api/demo/audit')outcome.result.nextCursor=loaded.data?.auditCursor??null;
  if(incremental&&route==='/api/store/load'&&input.paged) {
    const {keys,metadata}=await storeProjection(db,config,session,input,storeRevision);
    if(keys) {
      const filtered=await runAction(outcome.state,session,route,input,{storeChangedKeys:keys});
      outcome.result=filtered.result;
    }
    // A concurrent save after this request's snapshot must be requested on the
    // next refresh rather than being incorrectly acknowledged by this one.
    Object.assign(outcome.result,metadata);
  }
  return outcome.result;
}
