import {Database} from 'bun:sqlite'
import {mkdirSync,realpathSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,stat,lstat} from 'node:fs/promises'
import {join,resolve,isAbsolute} from 'node:path'
import {tmpdir} from 'node:os'
import {HarnessError,type ProfileConfig} from '@fastrd/harness-protocol'
import {execute,type Execute,type ProviderInput} from './providers.ts'
import {modelGateway,upstreamConfiguration} from './model-gateway.ts'
export interface ContainerConfiguration {image:string;socket?:string}
const unavailable=(message:string)=>new HarnessError(503,'ISOLATION_UNAVAILABLE',message)
export class ContainerExecutor {
  private lease:Database
  private recovery:Promise<void>|undefined
  readonly owner:string
  private docker:string
  private socket:string
  constructor(private dataDir:string,private configuration:ContainerConfiguration,private request:typeof fetch=fetch){
    if(process.getuid?.()===0)throw unavailable('Run the cloud control plane as an unprivileged service account')
    if(!/^(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/.test(configuration.image))throw unavailable('Cloud runner image must be pinned by SHA-256 digest or immutable image ID')
    this.docker=Bun.which('docker')??''
    if(!this.docker)throw unavailable('Docker is required for isolated cloud execution')
    this.socket=configuration.socket??'/var/run/docker.sock'
    if(!isAbsolute(this.socket)||this.socket.includes(','))throw unavailable('Docker socket must be an absolute local Unix socket')
    mkdirSync(dataDir,{recursive:true,mode:0o700})
    this.dataDir=realpathSync(dataDir)
    this.owner=createHash('sha256').update(this.dataDir).digest('hex')
    this.lease=new Database(join(this.dataDir,'runner-lease.sqlite'),{create:true})
    try{this.lease.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')}catch{this.lease.close();throw unavailable('Another cloud runtime already owns this data directory')}
  }
  validate(profile:ProfileConfig){try{upstreamConfiguration(profile)}catch(error){throw unavailable((error as Error).message)}}
  private engine(args:string[]){return Bun.spawn([this.docker,'--host',`unix://${this.socket}`,...args],{env:{PATH:'/usr/local/bin:/usr/bin:/bin'},stdout:'pipe',stderr:'ignore'})}
  private async command(args:string[]){
    const child=this.engine(args),output=new Response(child.stdout).text(),timer=setTimeout(()=>child.kill('SIGKILL'),10_000)
    try{const code=await child.exited,text=await output;if(code!==0)throw unavailable('Cloud container engine operation failed');return text}finally{clearTimeout(timer)}
  }
  ensureRecovered(){
    return this.recovery??=this.recover().catch(error=>{this.recovery=undefined;throw error})
  }
  private async recover(){
    const ids=(await this.command(['ps','--all','--quiet','--filter',`label=io.fastrd.harness.owner=${this.owner}`])).trim().split(/\s+/).filter(Boolean)
    if(ids.some(id=>! /^[a-f0-9]{12,64}$/.test(id))||ids.length>1000)throw unavailable('Unexpected orphan container inventory')
    if(ids.length)await this.command(['rm','--force',...ids])
  }
  async ready(){
    await this.ensureRecovered()
    await this.command(['image','inspect',this.configuration.image,'--format','{{.Id}}'])
  }
  close(){this.lease.close()}
  execute:Execute=async input=>{
    this.validate(input.profile);await this.ready();input.signal.throwIfAborted()
    const workspace=await realpath(input.session.workspace)
    const home=join(resolve(this.dataDir),'runner-homes',input.session.id)
    await mkdir(home,{recursive:true,mode:0o700})
    if(await realpath(home)!==home)throw unavailable('Runner home cannot be a symlink')
    const codexHome=join(home,'.codex')
    await mkdir(codexHome,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error})
    if(!(await lstat(codexHome)).isDirectory())throw unavailable('Runner configuration directory cannot be a symlink')
    const gateway=await mkdtemp(join(tmpdir(),'harness-gateway-'))
    const name=`fastharness-${crypto.randomUUID()}`
    let close:(()=>Promise<void>)|undefined
    try{
      close=await modelGateway(join(gateway,'provider.sock'),input.profile,input.task,input.signal,this.request)
      const mounts:string[]=[]
      const mount=(source:string,target:string,writable=false)=>{if(source.includes(',')||target.includes(','))throw unavailable('Container mount paths must not contain commas');mounts.push('--mount',`type=bind,source=${source},target=${target}${writable?'':',readonly'}`)}
      mount(workspace,'/workspace',input.profile.policy==='workspace'||input.task==='image');mount(home,'/home/runner',true);mount(gateway,'/gateway')
      const images=[]
      for(const [i,image]of input.images.entries()){const source=await realpath(image.path);mount(source,`/inputs/${i}`);images.push({...image,path:`/inputs/${i}`})}
      const skills:ProfileConfig['skills']={}
      for(const id of input.skills){const skill=input.profile.skills[id],source=await realpath(skill.path);if(!(await stat(source)).isFile())throw unavailable('Cloud skills must name a single reviewed file');mount(source,`/skills/${id}/SKILL.md`);skills[id]={...skill,path:`/skills/${id}/SKILL.md`}}
      const args=['run','--rm','--interactive','--init','--name',name,'--label',`io.fastrd.harness.owner=${this.owner}`,'--network','none','--ipc','private','--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--pids-limit','128','--memory','1g','--memory-swap','1g','--cpus','2','--ulimit','nofile=1024:1024','--ulimit','fsize=67108864:67108864','--user',`${process.getuid?.()??1000}:${process.getgid?.()??1000}`,'--workdir','/workspace','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=128m','--env','HOME=/home/runner','--env','CODEX_HOME=/home/runner/.codex','--env','OPENAI_API_KEY=harness-proxy','--env','OPENAI_BASE_URL=http://127.0.0.1:4387/v1','--env','ANTHROPIC_API_KEY=harness-proxy','--env','ANTHROPIC_BASE_URL=http://127.0.0.1:4387',...mounts,this.configuration.image]
      const isolated:ProviderInput={...input,isolated:true,hostWorkspace:workspace,session:{...input.session,workspace:'/workspace'},images,profile:{...input.profile,skills,env:{},command:undefined,args:[]},launch:(command,cliArgs)=>({command:this.docker,args:['--host',`unix://${this.socket}`,...args,command,...cliArgs],env:{PATH:'/usr/local/bin:/usr/bin:/bin'},cwd:workspace})}
      return await execute(isolated)
    }finally{
      const child=this.engine(['rm','--force',name]);const timer=setTimeout(()=>child.kill('SIGKILL'),10_000)
      try{await child.exited}finally{clearTimeout(timer);await close?.();await rm(gateway,{recursive:true,force:true})}
    }
  }
}
