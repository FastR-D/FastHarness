import {createServer, type IncomingMessage} from 'node:http'
import {chmod} from 'node:fs/promises'
import type {ProfileConfig} from '@fastrd/harness-protocol'

export function upstreamConfiguration(profile:ProfileConfig) {
  const codex=profile.provider==='codex',keyName=codex?'OPENAI_API_KEY':'ANTHROPIC_API_KEY',urlName=codex?'OPENAI_BASE_URL':'ANTHROPIC_BASE_URL'
  if(profile.command||profile.args.length||Object.keys(profile.env).some(key=>![keyName,urlName].includes(key)))throw new Error('Cloud profiles permit only the provider API key and base URL; custom commands, arguments and environment are forbidden')
  const key=profile.env[keyName]
  if(!key||key.length<8)throw new Error(`Cloud profile requires ${keyName}`)
  const base=new URL(profile.env[urlName]??(codex?'https://api.openai.com/v1':'https://api.anthropic.com'))
  if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash)throw new Error('Cloud model endpoint requires an HTTPS base URL without credentials, query or fragment')
  return {base,key,codex}
}
async function readBody(request:IncomingMessage){
  const chunks:Buffer[]=[];let size=0
  for await(const chunk of request){size+=chunk.length;if(size>24_000_000)throw new Error('Request too large');chunks.push(chunk)}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string,any>
}
/** The CLI receives a dummy key. This per-run, Unix-only gateway owns the real key. */
export async function modelGateway(socket:string,profile:ProfileConfig,task:'text'|'image',signal:AbortSignal,request:typeof fetch=fetch){
  const {base,key,codex}=upstreamConfiguration(profile)
  let calls=0,active=0
  const controllers=new Set<AbortController>()
  const server=createServer(async(incoming,outgoing)=>{
    if(signal.aborted||++calls>64||active>=2){outgoing.writeHead(429);outgoing.end();return}
    active++;const controller=new AbortController();controllers.add(controller)
    const abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});outgoing.on('close',abort)
    try{
      const path=incoming.url??''
      if(incoming.method==='GET'&&codex&&['/v1/models','/models'].includes(path)){
        outgoing.writeHead(200,{'content-type':'application/json'});outgoing.end(JSON.stringify({object:'list',data:[{id:profile.model,object:'model',owned_by:'harness'}]}));return
      }
      if(!codex&&incoming.method==='HEAD'&&path==='/api/hello'){outgoing.writeHead(204);outgoing.end();return}
      const allowed=codex?['/responses','/v1/responses']:['/v1/messages','/v1/messages?beta=true']
      if(incoming.method!=='POST'||!allowed.includes(path))throw new Error('Endpoint forbidden')
      const body=await readBody(incoming)
      if(body.model!==profile.model||body.previous_response_id||body.conversation||body.background)throw new Error('Model or conversation override forbidden')
      if(body.tools!==undefined&&!Array.isArray(body.tools))throw new Error('Invalid tools')
      for(const tool of body.tools??[]){
        if(!tool||typeof tool!=='object')throw new Error('Invalid tool')
        const type=tool.type
        if(codex?!['function','custom',...(task==='image'&&profile.imageGeneration?['image_generation']:[])].includes(type):type!==undefined&&type!=='custom')throw new Error('Hosted tool forbidden')
      }
      if(codex)body.store=false
      const url=base.href.replace(/\/$/,'')+(codex?'/responses':path)
      const beta=incoming.headers['anthropic-beta']
      if(beta!==undefined&&(typeof beta!=='string'||! /^[a-z0-9,-]{1,1024}$/.test(beta)))throw new Error('Invalid beta header')
      const response=await request(url,{method:'POST',headers:{'content-type':'application/json',...(codex?{authorization:`Bearer ${key}`}:{'x-api-key':key,'anthropic-version':'2023-06-01',...(beta?{'anthropic-beta':String(beta)}:{})})},body:JSON.stringify(body),signal:controller.signal,redirect:'error'})
      if(!response.ok){await response.body?.cancel();outgoing.writeHead(502);outgoing.end('{"error":"Provider request failed"}');return}
      outgoing.writeHead(200,{'content-type':response.headers.get('content-type')??'application/json','cache-control':'no-store'})
      const reader=response.body?.getReader();let bytes=0
      if(reader)try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>64_000_000)throw new Error('Provider response too large');if(!outgoing.write(value))await new Promise<void>((resolve,reject)=>{const drain=()=>{cleanup();resolve()},close=()=>{cleanup();reject(new Error('Client disconnected'))},cleanup=()=>{outgoing.off('drain',drain);outgoing.off('close',close)};outgoing.once('drain',drain);outgoing.once('close',close)})}}finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
      outgoing.end()
    }catch{
      if(!outgoing.headersSent)outgoing.writeHead(controller.signal.aborted?503:403)
      outgoing.end('{"error":"Model gateway rejected the request"}')
    }finally{active--;controllers.delete(controller);controller.abort();signal.removeEventListener('abort',abort)}
  })
  server.requestTimeout=30_000;server.headersTimeout=10_000
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve)})
  await chmod(socket,0o600)
  return async()=>{for(const controller of controllers)controller.abort();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
}
