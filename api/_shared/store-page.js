import {gzipSync} from 'node:zlib';

export const STORE_PAGE_ROWS=200;
const MAX_PAGE_BYTES=2*1024*1024;
export function storePage(reportRows,priceRows) {
 const rows=[];let bytes=Buffer.byteLength(JSON.stringify(priceRows))+256,hasMore=false;
 for(const row of reportRows){
  const size=Buffer.byteLength(JSON.stringify(row))+1;
  if(rows.length>=STORE_PAGE_ROWS||bytes+size>MAX_PAGE_BYTES){hasMore=true;break;}
  rows.push(row);bytes+=size;
 }
 if(hasMore&&!rows.length)throw Error('A saved report is too large to load. Admin review is required.');
 return {ok:true,reportRows:rows,priceRows,nextCursor:hasMore?rows.at(-1).report_key:null};
}
export function acceptsGzip(req) {
 const encoding=req.headers['accept-encoding']||'';
 return /\bgzip\b/i.test(encoding)&&!/\bgzip\s*;\s*q=0(?:\.0*)?(?:\s*,|\s*$)/i.test(encoding);
}

export function sendStoreJson(req,res,payload,{maxCompressedBytes=Infinity}={}) {
 // Compatibility for already-open clients requesting the complete history.
 // Browser fetch transparently decodes gzip; new clients use bounded pages.
 if(acceptsGzip(req)){
  const bytes=gzipSync(JSON.stringify(payload),{level:3});
  if(bytes.length>maxCompressedBytes)return false;
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.setHeader('Content-Encoding','gzip');res.setHeader('Vary','Accept-Encoding');
  res.status(200).end(bytes);return true;
 }
 res.status(200).json(payload);
 return true;
}
