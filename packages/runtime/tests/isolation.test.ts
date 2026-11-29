import {afterEach,expect,test} from 'bun:test'
import {mkdtemp,rm,writeFile,mkdir,symlink} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {request as httpRequest} from 'node:http'
import {ProfileInput,type ProfileConfig} from '@fastrd/harness-protocol'
import {Runtime} from '../src/server.ts'
import {ContainerExecutor} from '../src/isolation.ts'
import {modelGateway,upstreamConfiguration} from '../src/model-gateway.ts'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const close of cleanup.splice(0))await close()})
async function directory(){const dir=await mkdtemp(join(tmpdir(),'harness-isolation-test-'));cleanup.push(()=>rm(dir,{recursive:true,force:true}));return dir}
const profile=(workspaceRoot:string)=>({...ProfileInput.parse({id:'codex',name:'Cloud',provider:'codex',model:'fixed-model',policy:'review',workspaceRoot,apps:['fastfigure','fastwrite'],subjects:['alice'],env:{OPENAI_API_KEY:'private-provider-key'}}),version:1})
function call(socketPath:string,path:string,body?:unknown){return new Promise<{status:number;body:string}>((resolve,reject)=>{const req=httpRequest({socketPath,path,method:body?'POST':'GET'},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode!,body}))});req.on('error',reject);req.end(body?JSON.stringify(body):undefined)})}
test('cloud refuses execution before writing a run and never falls back to host execute',async()=>{
 const dir=await directory();let spawned=false;const runtime=new Runtime({dataDir:dir,token:'x'.repeat(40),mode:'cloud',execute:async()=>{spawned=true;return ''},authenticate:async()=>({subject:'alice',admin:false,local:false})});cleanup.unshift(()=>runtime.close());const p=profile(join(dir,'workspace'));await runtime.saveProfile(Object.fromEntries(Object.entries(p).filter(([k])=>k!=='version')))
 const session=await (await runtime.fetch(new Request('http://local/api/harness/v1/sessions',{method:'POST',body:JSON.stringify({app:'fastfigure',projectId:'p',profileId:'codex'})}))).json() as {id:string}
 const response=await runtime.fetch(new Request(`http://local/api/harness/v1/sessions/${session.id}/runs`,{method:'POST',body:JSON.stringify({requestId:'r',content:'hello'})}));expect(response.status).toBe(503);expect(await response.json()).toMatchObject({error:{code:'ISOLATION_UNAVAILABLE'}});expect(spawned).toBe(false);expect(runtime.store.all('run')).toEqual([])
})
test('cloud rejects mutable images, unsafe endpoints and process injection settings',()=>{
 expect(()=>new ContainerExecutor('/tmp',{image:'runner:latest'})).toThrow('pinned')
 for(const change of ([{command:'/bin/sh'},{args:['--unsafe']},{env:{OPENAI_API_KEY:'private-key',HOME:'/host'}},{env:{OPENAI_API_KEY:'private-key',OPENAI_BASE_URL:'http://localhost'}}] as Partial<ProfileConfig>[]))expect(()=>upstreamConfiguration({...profile('/tmp'),...change})).toThrow()
})
test('model gateway owns credentials and rejects alternate models, retrieval, hosted tools and redirects',async()=>{
 const dir=await directory(),socket=join(dir,'model.sock');const requests:{url:string;headers:Headers;body:any;redirect:unknown}[]=[]
 const mock=(async(url,init)=>{requests.push({url:String(url),headers:new Headers(init?.headers),body:JSON.parse(init!.body as string),redirect:init?.redirect});return Response.json({ok:true})}) as typeof fetch
 const close=await modelGateway(socket,profile(dir),'text',new AbortController().signal,mock);cleanup.unshift(close)
 for(const [path,body]of [['/v1/responses/foreign',undefined],['/v1/responses',{model:'other'}],['/v1/responses',{model:'fixed-model',previous_response_id:'foreign'}],['/v1/responses',{model:'fixed-model',tools:[{type:'web_search'}]}]] as const)expect((await call(socket,path,body)).status).toBe(403)
 expect(requests).toHaveLength(0)
 expect((await call(socket,'/v1/models')).status).toBe(200)
 expect((await call(socket,'/v1/responses',{model:'fixed-model',store:true})).status).toBe(200)
 expect(requests[0]).toMatchObject({url:'https://api.openai.com/v1/responses',redirect:'error',body:{store:false}});expect(requests[0].headers.get('authorization')).toBe('Bearer private-provider-key')
})
test.skipIf(!process.env.TEST_RUNNER_IMAGE)('real container isolates host files, other users, network, environment and review writes; cancellation removes it',async()=>{
 const dir=await directory(),workspace=join(dir,'workspace');await mkdir(workspace);const host=join(dir,'host-secret'),other=join(dir,'other-user');await writeFile(host,'secret');await writeFile(other,'other');await symlink(host,join(workspace,'escape'))
 const hostServer=Bun.serve({port:0,hostname:'127.0.0.1',fetch:()=>new Response('host')});cleanup.unshift(async()=>{await hostServer.stop(true)})
 const p=profile(workspace),executor=new ContainerExecutor(dir,{image:process.env.TEST_RUNNER_IMAGE!}),controller=new AbortController()
 cleanup.unshift(async()=>executor.close())
 const input={profile:p,session:{id:crypto.randomUUID(),workspace,subject:'alice',app:'fastfigure' as const,projectId:'p',profileId:p.id,title:'test',createdAt:'',updatedAt:''},content:JSON.stringify({host,other,port:hostServer.port,secret:p.env.OPENAI_API_KEY}),images:[],skills:[],task:'text' as const,signal:controller.signal,emit:()=>{},bind:()=>{},approval:()=>{},artifact:()=>{}}
 const result=JSON.parse(await executor.execute(input));expect(result).toEqual({host:false,other:false,symlink:false,root:false,workspace:false,network:false,home:'/home/runner',key:'harness-proxy',secretEnvironment:false,models:['fixed-model']})
 const pending=executor.execute({...input,content:'wait'});void pending.catch(()=>{});await Bun.sleep(1500);controller.abort();await expect(pending).rejects.toThrow()
 const check=Bun.spawn(['docker','ps','--filter','name=fastharness-','--format','{{.Names}}'],{stdout:'pipe'});expect((await new Response(check.stdout).text()).trim()).toBe('');expect(await check.exited).toBe(0)
},30_000)

for(const policy of ['review','workspace'] as const)test.skipIf(!process.env.TEST_NATIVE_RUNNER_IMAGE)(`real Codex ${policy} CLI completes through the isolated credential gateway`,async()=>{
 const dir=await directory(),workspace=join(dir,'workspace');await mkdir(workspace)
 let calls=0
 const modelFetch=(async(_url,init)=>{
  const body=JSON.parse(init!.body as string);expect(body.model).toBe('gpt-5.4');expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-provider-key');calls++
  const item={type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'isolated success',annotations:[]}]}
  const response={id:'resp_fixture',object:'response',created_at:1700000000,model:body.model,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:2,total_tokens:12}}
  const events=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},{type:'response.content_part.added',item_id:'msg_1',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}},{type:'response.output_text.delta',item_id:'msg_1',output_index:0,content_index:0,delta:'isolated success'},{type:'response.output_text.done',item_id:'msg_1',output_index:0,content_index:0,text:'isolated success'},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}]
  return new Response(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}})
 }) as typeof fetch
 const executor=new ContainerExecutor(dir,{image:process.env.TEST_NATIVE_RUNNER_IMAGE!},modelFetch),p={...profile(workspace),model:'gpt-5.4',policy}
 cleanup.unshift(async()=>executor.close())
 const result=await executor.execute({profile:p,session:{id:crypto.randomUUID(),workspace,subject:'alice',app:'fastfigure',projectId:'p',profileId:p.id,title:'native',createdAt:'',updatedAt:''},content:'Say isolated success. Do not use any tools.',images:[],skills:[],task:'text',signal:AbortSignal.timeout(20_000),emit:()=>{},bind:()=>{},approval:()=>{},artifact:()=>{}})
 expect(result).toBe('isolated success');expect(calls).toBe(1)
},30_000)

test.skipIf(!process.env.TEST_NATIVE_RUNNER_IMAGE)('real Claude CLI completes through the isolated credential gateway',async()=>{
 const dir=await directory(),workspace=join(dir,'workspace');await mkdir(workspace);let calls=0
 const modelFetch=(async(_url,init)=>{
  const body=JSON.parse(init!.body as string);expect(body.model).toBe('claude-sonnet-4-6');expect(new Headers(init?.headers).get('x-api-key')).toBe('private-provider-key');calls++
  const events=[{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'isolated success'}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:2}},{type:'message_stop'}]
  return new Response(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}})
 }) as typeof fetch
 const executor=new ContainerExecutor(dir,{image:process.env.TEST_NATIVE_RUNNER_IMAGE!},modelFetch),p={...profile(workspace),provider:'claude' as const,model:'claude-sonnet-4-6',env:{ANTHROPIC_API_KEY:'private-provider-key'}}
 cleanup.unshift(async()=>executor.close())
 const result=await executor.execute({profile:p,session:{id:crypto.randomUUID(),workspace,subject:'alice',app:'fastfigure',projectId:'p',profileId:p.id,title:'native',createdAt:'',updatedAt:''},content:'Say isolated success. Do not use any tools.',images:[],skills:[],task:'text',signal:AbortSignal.timeout(20_000),emit:()=>{},bind:()=>{},approval:()=>{},artifact:()=>{}})
 expect(result).toBe('isolated success');expect(calls).toBeGreaterThanOrEqual(1)
},30_000)

test('management credentials can inspect isolation but cannot create or list user sessions',async()=>{
 const dir=await directory(),token='m'.repeat(40),runtime=new Runtime({dataDir:dir,token,mode:'cloud'});cleanup.unshift(()=>runtime.close())
 const call=(path:string,method='GET')=>runtime.fetch(new Request('http://local/api/harness/v1/'+path,{method,headers:{authorization:`Bearer ${token}`}}))
 const info=await call('info');expect(info.status).toBe(200);expect(await info.json()).toMatchObject({execution:{available:false,isolation:'unavailable'}})
 expect((await call('configuration/profiles')).status).toBe(200)
 expect((await call('sessions')).status).toBe(403);expect((await call('sessions','POST')).status).toBe(403)
})

test.skipIf(!process.env.TEST_RUNNER_IMAGE)('exclusive runtime lease prevents concurrent owners and recovers only its own orphan containers',async()=>{
 const dir=await directory(),image=process.env.TEST_RUNNER_IMAGE!,first=new ContainerExecutor(dir,{image})
 expect(()=>new ContainerExecutor(dir,{image})).toThrow('already owns')
 const engine=async(args:string[])=>{const child=Bun.spawn(['docker',...args],{stdout:'pipe',stderr:'pipe'});const text=await new Response(child.stdout).text();expect(await child.exited).toBe(0);return text.trim()}
 const mine=await engine(['create','--label',`io.fastrd.harness.owner=${first.owner}`,image]),other=await engine(['create','--label','io.fastrd.harness.owner=another-runtime',image]);first.close()
 cleanup.unshift(async()=>{await engine(['rm','--force',other])})
 const restarted=new ContainerExecutor(dir,{image});cleanup.unshift(async()=>restarted.close());await restarted.ensureRecovered()
 const names=await engine(['ps','--all','--quiet','--no-trunc']);expect(names).not.toContain(mine);expect(names).toContain(other)
 // Subsequent requests must not reap live containers belonging to this same runtime.
 const live=await engine(['create','--label',`io.fastrd.harness.owner=${restarted.owner}`,image]);cleanup.unshift(async()=>{await engine(['rm','--force',live])});await restarted.ensureRecovered();expect(await engine(['ps','--all','--quiet','--no-trunc'])).toContain(live)
},30_000)

test.skipIf(!process.env.TEST_RUNNER_IMAGE)('OS releases the runtime lease after an abrupt process death',async()=>{
 const dir=await directory(),image=process.env.TEST_RUNNER_IMAGE!
 const child=Bun.spawn([process.execPath,'--eval',`import {ContainerExecutor} from ${JSON.stringify(new URL('../src/isolation.ts',import.meta.url).pathname)};new ContainerExecutor(${JSON.stringify(dir)},{image:${JSON.stringify(image)}});console.log('leased');setInterval(()=>{},1000)`],{stdout:'pipe',stderr:'pipe'})
 const reader=child.stdout.getReader(),timer=setTimeout(()=>child.kill('SIGKILL'),5000)
 try{const result=await reader.read();expect(new TextDecoder().decode(result.value)).toContain('leased');expect(()=>new ContainerExecutor(dir,{image})).toThrow('already owns')}finally{clearTimeout(timer);reader.releaseLock();child.kill('SIGKILL');await child.exited}
 const recovered=new ContainerExecutor(dir,{image});await recovered.ensureRecovered();recovered.close()
},10_000)
