import {test,expect} from 'bun:test'
import {mkdir,mkdtemp,rm,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execute} from '../src/providers.ts'
import type {ProviderInput} from '../src/providers.ts'
import {ProfileInput} from '@fastrd/harness-protocol'

for(const task of ['text','image'] as const)test(`native Codex ${task} event contract`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'harness-native-'))
 try{
  const alias=join(dir,'parent-alias')
  await mkdir(join(dir,'workspace'))
  await symlink(dir,alias)
  const root=join(alias,'workspace')
  const artifacts:Record<string,unknown>[]=[],events:string[]=[]
  const profile={...ProfileInput.parse({id:'native',name:'Fixture',provider:'codex',model:'fixture',policy:'workspace',imageGeneration:true,workspaceRoot:root,apps:['fastfigure'],subjects:['alice'],command:process.execPath,args:[join(import.meta.dir,'provider-fixture.ts')]}),version:1}
  const input:ProviderInput={task,profile,session:{id:'session',subject:'alice',app:'fastfigure',projectId:'project',profileId:'native',title:'Fixture',createdAt:'',updatedAt:'',workspace:root},content:task,images:[],skills:[],signal:AbortSignal.timeout(10000),emit:(_type,data)=>{if(data.text)events.push(String(data.text))},bind:id=>expect(id).toBe('fixture-thread'),approval:()=>{throw new Error('Unexpected approval')},artifact:data=>artifacts.push(data)}
  const output=await execute(input)
  expect(events.join('')).not.toContain('must not leak')
  if(task==='text'){expect(output).toBe('hello');expect(events).toEqual(['checking…','hello'])}
  else{expect(artifacts).toHaveLength(1);expect(artifacts[0]!.mediaType).toBe('image/png');expect(String(artifacts[0]!.base64)).toStartWith('iVBOR')}
 }finally{await rm(dir,{recursive:true,force:true})}
},15000)
