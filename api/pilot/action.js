import { getRequestSession } from '../_shared/session.js';
import { readBody } from '../_shared/supabase.js';
import { execute } from '../../pilot/repository.mjs';
import { acceptsGzip, sendStoreJson } from '../_shared/store-page.js';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST') return res.status(405).json({ok:false});
  const auth=getRequestSession(req);
  if(!auth.ok) return res.status(401).json({ok:false,error:'Please sign in.'});
  const origin=req.headers.origin;
  if(origin) {
    try {if(new URL(origin).host!==req.headers.host) return res.status(403).json({ok:false,error:'Use the station app directly.'});}
    catch{return res.status(403).json({ok:false});}
  }
  try {
    const body=readBody(req);
    if(JSON.stringify(body).length>3*1024*1024) return res.status(413).json({ok:false,error:'Photo is too large. Take a closer photo.'});
    const pagedStore=body.route==='/api/store/load'&&body.input?.paged===true;
    const packAdminSnapshot=pagedStore&&auth.session.role==='Admin'&&!body.input.after&&acceptsGzip(req);
    const result=await execute(auth.session,body,{packAdminSnapshot});
    if(packAdminSnapshot) {
      // Leave room under Vercel's response limit. Larger histories still use
      // the same bounded pages the client already knows how to read.
      if(sendStoreJson(req,res,result,{maxCompressedBytes:3*1024*1024}))return;
      return sendStoreJson(req,res,await execute(auth.session,body));
    }
    if(pagedStore) return sendStoreJson(req,res,result);
    return res.status(200).json(result);
  }catch(error){return res.status(error.status||400).json({ok:false,error:error.message,...(error.staleDraft?{staleDraft:true}:{}),...(error.retryableConflict?{retryableConflict:true}:{}),...(error.code==='STATION_RECORDS_UNAVAILABLE'?{code:error.code}:{})});}
}
