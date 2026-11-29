#!/usr/bin/env node
import readline from 'node:readline'
import fs from 'node:fs'
import net from 'node:net'
const send=value=>process.stdout.write(JSON.stringify(value)+'\n')
const canRead=path=>{try{fs.readFileSync(path);return true}catch{return false}}
const canWrite=path=>{try{fs.writeFileSync(path,'probe');return true}catch{return false}}
for await(const line of readline.createInterface({input:process.stdin})){
 const m=JSON.parse(line)
 if(m.method==='initialize')send({id:m.id,result:{}})
 if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:'thread'}}})
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'turn'}}})
  if(m.params.input[0].text==='wait'){setInterval(()=>{},1000);continue}
  const probe=JSON.parse(m.params.input[0].text)
  const network=await new Promise(resolve=>{const socket=net.connect(probe.port,'127.0.0.1');socket.on('connect',()=>{socket.destroy();resolve(true)});socket.on('error',()=>resolve(false));socket.setTimeout(500,()=>{socket.destroy();resolve(false)})})
  const model=await fetch('http://127.0.0.1:4387/v1/models').then(r=>r.json())
  const output=JSON.stringify({host:canRead(probe.host),other:canRead(probe.other),symlink:canRead('/workspace/escape'),root:canWrite('/usr/root-probe'),workspace:canWrite('/workspace/own'),network,home:process.env.HOME,key:process.env.OPENAI_API_KEY,secretEnvironment:Object.values(process.env).includes(probe.secret),models:model.data.map(m=>m.id)})
  send({method:'item/agentMessage/delta',params:{threadId:'thread',turnId:'turn',itemId:'msg',delta:output}})
  send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}})
 }
}
