import test from 'node:test';
import assert from 'node:assert/strict';
import { loadStorePages,clearStorePageCache } from '../src/store-pages.js';
import { randomUUID } from 'node:crypto';
import { execute } from '../pilot/repository.mjs';
import { fixture } from './pilot-fixture.mjs';

test('Admin history reads committed pages without importing sources or writing revisions',async()=>{
 const {state,admin}=fixture();
 const template=Object.values(state.reports)[0];
 for(let i=0;i<203;i++){
  const date=new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10);
  state.reports[`Liloan__${date}__shift-3`]={...structuredClone(template),date,shiftId:'shift-3'};
 }
 const saved=structuredClone(state),calls=[];
 const db={
  from(table){
   assert.equal(table,'fueltech_pilot_config');
   const query={select(){return this;},eq(){return this;},async single(){
    return {data:{mode:'shadow',start_date:state.startDate,storage_version:2}};
   }};
   return query;
  },
  async rpc(name){
   calls.push(name);
   assert.equal(name,'fueltech_pilot_load_compact');
   return {data:{data:state,revision:12}};
  },
 };
 const load=(input,packAdminSnapshot=false)=>execute(admin,{
  route:'/api/store/load',input:{paged:true,...input},mode:state.mode,startDate:state.startDate,mutationId:randomUUID(),
 },{db,packAdminSnapshot,posRead:()=>assert.fail('Admin should not import POS data while opening reports')});

 const first=await load({});
 assert.ok(first.nextCursor);
 assert.equal(first.storeRevision,12);
 const rest=await load({after:first.nextCursor});
 const packed=await load({},true);
 assert.deepEqual([...first.reportRows,...rest.reportRows].map(r=>r.report_key),packed.reportRows.map(r=>r.report_key));
 assert.deepEqual(packed.reportRows.map(r=>r.report_key),Object.keys(state.reports).sort());
 assert.ok(packed.reportRows.some(row=>row.data.confirmed));
 assert.deepEqual(state,saved);
 const unchanged=await load({sinceRevision:12,storeScope:first.storeScope});
 assert.equal(unchanged.delta,true);
 assert.deepEqual(unchanged.reportRows,[]);
 assert.equal(calls.length,4);
});
test('targeted refresh merges changes, retains history and fully replaces data across roles',async()=>{
 clearStorePageCache();const calls=[];let n=0;
 const post=async input=>{
  calls.push(input);n++;
  return n===1?{reportRows:[{report_key:'old',data:{notes:'history'}},{report_key:'new',data:{notes:'before'}}],priceRows:[{price:1}],storeRevision:10,storeScope:'Cashier',delta:false}
   :n===2?{reportRows:[{report_key:'new',data:{notes:'after'}}],priceRows:[{price:2}],storeRevision:11,storeScope:'Cashier',delta:true}
   :{reportRows:[{report_key:'old',data:{confirmed:true}}],priceRows:[],storeRevision:11,storeScope:'Approver',delta:false};
 };
 await loadStorePages(post,undefined,{cacheKey:'session'});
 const next=await loadStorePages(post,undefined,{cacheKey:'session'});
 assert.equal(calls[1].sinceRevision,10);assert.equal(next.reportRows.length,2);assert.equal(next.reportRows.find(r=>r.report_key==='new').data.notes,'after');
 const restricted=await loadStorePages(post,undefined,{cacheKey:'session'});
 assert.equal(restricted.reportRows.length,1);assert.equal(restricted.reportRows[0].data.notes,undefined);
});
test('interrupted paged refresh cannot publish a partial cache',async()=>{
 clearStorePageCache();const initial={reportRows:[{report_key:'old'}],priceRows:[],storeRevision:1,storeScope:'Admin',delta:false};
 await loadStorePages(async()=>initial,undefined,{cacheKey:'session'});
 await assert.rejects(loadStorePages(async input=>input.after?Promise.reject(Error('offline')):{reportRows:[{report_key:'new'}],priceRows:[],nextCursor:'new',storeRevision:2,storeScope:'Admin',delta:true},undefined,{cacheKey:'session'}),/offline/);
 let since;await loadStorePages(async input=>{since=input.sinceRevision;return {...initial,reportRows:[],delta:true};},undefined,{cacheKey:'session'});assert.equal(since,1);
});

test('Admin retries a changed snapshot without merging reports from two revisions',async()=>{
 const page=(revision,key,nextCursor=null)=>({storeRevision:revision,storeScope:'Admin',delta:false,
  reportRows:[{report_key:key}],priceRows:[],nextCursor});
 const pages=[page(1,'stale','stale'),page(2,'wrong'),page(2,'fresh','fresh'),page(2,'last')];
 const cursors=[];
 const result=await loadStorePages(async ({after})=>{cursors.push(after);return pages.shift();},undefined,{snapshotRetries:2});
 assert.deepEqual(cursors,[undefined,'stale',undefined,'fresh']);
 assert.deepEqual(result.reportRows.map(row=>row.report_key),['fresh','last']);
});
